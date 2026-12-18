import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navMocks = vi.hoisted(() => ({
  token: "uat-preview",
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: navMocks.token }),
}));

import * as emailUnsubscribeRouteModule from "@/app/api/email/unsubscribe/[token]/route";
import {
  dynamic as emailUnsubscribeDynamic,
  GET,
  POST,
  runtime as emailUnsubscribeRuntime,
} from "@/app/api/email/unsubscribe/[token]/route";
import {
  clientIpKey,
  resetEmailUnsubscribeRateLimitForTests,
} from "@/app/api/_utils/email-unsubscribe";
import EmailUnsubscribePage, {
  generateStaticParams,
  metadata as emailUnsubscribeMetadata,
} from "@/app/email/unsubscribe/[token]/page";
import EmailUnsubscribePageClient from "@/app/email/unsubscribe/[token]/page-client";
import {
  attachEmailPreferenceAnchorScroll,
  PROFILE_PANE_SHOWN_EVENT,
} from "@/lib/navigation/profile-pane";
import {
  isAnalyticsExemptRoute,
  isOnboardingAdmissionExemptRoute,
  isPublicEditorialOrLegalRoute,
  isPublicRoute,
} from "@/lib/navigation/routes";
import { normalizeApiPathToTemplate } from "@/lib/observability/api-route-map";
import { captureGrowthAttribution } from "@/lib/observability/growth";
import { redactObservabilityLog } from "@/lib/observability/log-redactor";
import {
  buildWebAnalyticsBootstrap,
  resolveAnalyticsPageContext,
} from "@/lib/observability/page-context";
import { resolveRouteId } from "@/lib/observability/route-map";
import {
  classifyEmailUnsubscribeToken,
  isLifecycleReminderCategory,
  manageHrefForCategory,
} from "@/lib/services/email-unsubscribe-service";
import { proxy } from "@/proxy";

const SAMPLE_ACTIVITY_TOKEN = `${"a".repeat(64)}.12345678-1234-4234-8234-1234567890ab.${"b".repeat(64)}`;
const SAMPLE_UPDATES_TOKEN = `12345678-1234-4234-8234-1234567890ab.${"c".repeat(64)}`;
const SAMPLE_SUBSCRIPTION_TOKEN = `12345678-1234-4234-8234-1234567890ab.87654321-4321-4321-8321-ba0987654321.${"d".repeat(64)}`;
const SAMPLE_WELCOME_TOKEN = `welcome.${"e".repeat(64)}.1700000000.${"f".repeat(64)}`;
const SAMPLE_LIFECYCLE_TIER3_TOKEN = `lifecycle.${"a".repeat(64)}.1797592000123456.${"1".repeat(32)}.tier3.${"b".repeat(64)}`;
const SAMPLE_LIFECYCLE_TIER4_TOKEN = `lifecycle.${"a".repeat(64)}.1797592000123456.0.tier4.${"c".repeat(64)}`;
const SAMPLE_LIFECYCLE_ALL_TOKEN = `lifecycle.${"a".repeat(64)}.1797592000123456.${"2".repeat(32)}.all.${"d".repeat(64)}`;
const SAMPLE_LIFECYCLE_SUBAGENT_TOKEN = `lifecycle.${"a".repeat(64)}.1797592000123456.${"3".repeat(32)}.location.${"e".repeat(64)}`;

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
    expect(
      classifyEmailUnsubscribeToken(
        `welcome.${"e".repeat(64)}.1700000000650421.${"1".repeat(32)}.${"2".repeat(32)}.${"f".repeat(64)}`,
      ),
    ).toBe("welcome");
    expect(
      classifyEmailUnsubscribeToken(
        `welcome.${"e".repeat(64)}.1700000000650421.0.0.${"f".repeat(64)}`,
      ),
    ).toBe("welcome");
    // Unfenced welcome token without timestamp must be rejected
    expect(
      classifyEmailUnsubscribeToken(`welcome.${"e".repeat(64)}.${"f".repeat(64)}`),
    ).toBeNull();
    // Lifecycle reminder tokens (tier3, tier4, all, allowed subagent scopes)
    expect(classifyEmailUnsubscribeToken(SAMPLE_LIFECYCLE_TIER3_TOKEN)).toBe(
      "lifecycle_tier3",
    );
    expect(classifyEmailUnsubscribeToken(SAMPLE_LIFECYCLE_TIER4_TOKEN)).toBe(
      "lifecycle_tier4",
    );
    expect(classifyEmailUnsubscribeToken(SAMPLE_LIFECYCLE_ALL_TOKEN)).toBe(
      "lifecycle",
    );
    expect(classifyEmailUnsubscribeToken(SAMPLE_LIFECYCLE_SUBAGENT_TOKEN)).toBe(
      "lifecycle",
    );
    expect(isLifecycleReminderCategory("lifecycle_tier3")).toBe(true);
    expect(isLifecycleReminderCategory("lifecycle_tier4")).toBe(true);
    expect(isLifecycleReminderCategory("lifecycle")).toBe(true);
    expect(isLifecycleReminderCategory("welcome")).toBe(false);
    // Blocked or unknown lifecycle scopes and malformed tokens must be rejected
    expect(
      classifyEmailUnsubscribeToken(
        `lifecycle.${"a".repeat(64)}.1797592000123456.0.messages.${"b".repeat(64)}`,
      ),
    ).toBeNull();
    expect(
      classifyEmailUnsubscribeToken(
        `lifecycle.${"a".repeat(64)}.1797592000123456.0.feed.${"b".repeat(64)}`,
      ),
    ).toBeNull();
    expect(
      classifyEmailUnsubscribeToken(
        `lifecycle.${"a".repeat(64)}.1797592000123456.0.unknown.${"b".repeat(64)}`,
      ),
    ).toBeNull();
    expect(
      classifyEmailUnsubscribeToken(
        `lifecycle.${"a".repeat(64)}.0123456789.0.tier3.${"b".repeat(64)}`,
      ),
    ).toBeNull();
    expect(classifyEmailUnsubscribeToken("../../etc/passwd")).toBeNull();
    expect(classifyEmailUnsubscribeToken("")).toBeNull();

    process.env.NEXT_PUBLIC_APP_ENV = "production";
    expect(classifyEmailUnsubscribeToken("uat-preview")).toBeNull();
    expect(classifyEmailUnsubscribeToken("email-unsubscribe-probe")).toBeNull();
    expect(classifyEmailUnsubscribeToken("native-unsubscribe-token")).toBeNull();

    expect(manageHrefForCategory("activity")).toBe(
      "/one/profile/account#email-updates",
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

    expect(emailUnsubscribeDynamic).toBe("force-dynamic");
    expect(emailUnsubscribeRuntime).toBe("nodejs");
    expect(Object.keys(emailUnsubscribeRouteModule).sort()).toEqual([
      "GET",
      "POST",
      "dynamic",
      "runtime",
    ]);

    expect(
      normalizeApiPathToTemplate(`/api/email/unsubscribe/${SAMPLE_WELCOME_TOKEN}`),
    ).toBe("/api/email/unsubscribe/{token}");
    expect(
      normalizeApiPathToTemplate(`/api/email/unsubscribe/${SAMPLE_ACTIVITY_TOKEN}?x=1`),
    ).toBe("/api/email/unsubscribe/{token}");

    window.localStorage.removeItem("hushh_growth_context_v1");
    captureGrowthAttribution(`/email/unsubscribe/${SAMPLE_WELCOME_TOKEN}`);
    expect(window.localStorage.getItem("hushh_growth_context_v1")).toBeNull();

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
    expect(
      redactObservabilityLog(
        `POST https://one.hussh.ai/email/unsubscribe/${SAMPLE_LIFECYCLE_TIER3_TOKEN} 200`,
      ),
    ).not.toContain(SAMPLE_LIFECYCLE_TIER3_TOKEN);
    expect(
      normalizeApiPathToTemplate(
        `/api/email/unsubscribe/${SAMPLE_LIFECYCLE_TIER4_TOKEN}`,
      ),
    ).toBe("/api/email/unsubscribe/{token}");
    const lifecycleCtx = resolveAnalyticsPageContext(
      `https://one.hussh.ai/email/unsubscribe/${SAMPLE_LIFECYCLE_TIER3_TOKEN}`,
      "",
    );
    expect(lifecycleCtx.page_location).toBe(
      "https://one.hussh.ai/email/unsubscribe",
    );
    expect(lifecycleCtx.page_location).not.toContain("lifecycle.");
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

    const lifecyclePostReq = new NextRequest(
      `https://one.hussh.ai/email/unsubscribe/${SAMPLE_LIFECYCLE_TIER3_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      },
    );
    const lifecyclePostRes = proxy(lifecyclePostReq);
    expect(lifecyclePostRes.headers.get("x-middleware-rewrite")).toBe(
      `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_LIFECYCLE_TIER3_TOKEN}`,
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
        return new Response(
          "<!doctype html><title>Activity emails</title><p>Activity emails for this choice are off.</p>",
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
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
      manageHref: "/one/profile/account#email-updates",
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

    // Lifecycle reminder GET + POST (tier3, tier4, all, allowed subagent)
    for (const [token, expectedCategory] of [
      [SAMPLE_LIFECYCLE_TIER3_TOKEN, "lifecycle_tier3"],
      [SAMPLE_LIFECYCLE_TIER4_TOKEN, "lifecycle_tier4"],
      [SAMPLE_LIFECYCLE_ALL_TOKEN, "lifecycle"],
      [SAMPLE_LIFECYCLE_SUBAGENT_TOKEN, "lifecycle"],
    ] as const) {
      const lcGet = await GET(
        new NextRequest(
          `https://uat.one.hussh.ai/api/email/unsubscribe/${token}`,
        ),
        { params: Promise.resolve({ token }) },
      );
      expect(lcGet.status).toBe(200);
      await expect(lcGet.json()).resolves.toMatchObject({
        version: 1,
        canUnsubscribe: true,
        category: expectedCategory,
        manageHref: "/one/profile/account#email-updates",
        preview: false,
      });

      const lcPost = await POST(
        new NextRequest(
          `https://uat.one.hussh.ai/api/email/unsubscribe/${token}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: "List-Unsubscribe=One-Click",
          },
        ),
        { params: Promise.resolve({ token }) },
      );
      expect(lcPost.status).toBe(200);
      await expect(lcPost.json()).resolves.toMatchObject({
        version: 1,
        unsubscribed: true,
        category: expectedCategory,
        manageHref: "/one/profile/account#email-updates",
        preview: false,
      });
    }

    // Blocked scope lifecycle token must fail closed with 400 before calling upstream
    const blockedToken = `lifecycle.${"a".repeat(64)}.1797592000123456.0.messages.${"b".repeat(64)}`;
    const callsBeforeBlocked = fetchSpy.mock.calls.length;
    const blockedRes = await POST(
      new NextRequest(
        `https://uat.one.hussh.ai/api/email/unsubscribe/${blockedToken}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "unsubscribe" }),
        },
      ),
      { params: Promise.resolve({ token: blockedToken }) },
    );
    expect(blockedRes.status).toBe(400);
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeBlocked);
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
    expect(
      screen.getByRole("link", { name: /Open email preferences in Hussh One/i }),
    ).toHaveClass("w-full", "whitespace-normal");
    expect(screen.getByRole("link", { name: /Privacy/i })).toHaveAttribute(
      "href",
      "/privacy",
    );
  });

  it("rejects arbitrary 200 text/html on activity POST and enforces chunked 413 + GCLB hop rate limits", async () => {
    // 1. Arbitrary 200 text/html (e.g. SSO/WAF page) on activity POST MUST return 503, never 200
    global.fetch = vi.fn(async () =>
      new Response("<!doctype html><html><body>Sign in</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    ) as typeof fetch;

    const wafHtmlRes = await POST(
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
    expect(wafHtmlRes.status).toBe(503);

    // 2. Chunked stream exceeding 256 bytes WITHOUT Content-Length header returns 413
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"action":"'));
        controller.enqueue(new TextEncoder().encode("u".repeat(300)));
        controller.enqueue(new TextEncoder().encode('"}'));
        controller.close();
      },
    });
    const chunkedReq = new NextRequest(
      `https://uat.one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: chunkedStream,
        duplex: "half",
      },
    );
    expect(chunkedReq.headers.get("content-length")).toBeNull();
    const chunked413 = await POST(chunkedReq, {
      params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }),
    });
    expect(chunked413.status).toBe(413);

    // 3. Trusted proxy hop (GCLB -> Cloud Run): shared rightmost GCLB IP must NOT lock out other visitors
    resetEmailUnsubscribeRateLimitForTests();
    const visitor1Req = () =>
      new NextRequest("https://uat.one.hussh.ai/api/email/unsubscribe/uat-preview", {
        headers: { "X-Forwarded-For": "203.0.113.10, 34.111.0.5" },
      });
    expect(clientIpKey(visitor1Req())).toBe("203.0.113.10");

    for (let i = 0; i < 30; i += 1) {
      const ok = await GET(visitor1Req(), {
        params: Promise.resolve({ token: "uat-preview" }),
      });
      expect(ok.status).toBe(200);
    }
    const throttledVisitor1 = await GET(visitor1Req(), {
      params: Promise.resolve({ token: "uat-preview" }),
    });
    expect(throttledVisitor1.status).toBe(429);

    // Spoofed caller prefix on visitor 1 still resolves to 203.0.113.10 and stays 429
    const spoofedVisitor1 = await GET(
      new NextRequest("https://uat.one.hussh.ai/api/email/unsubscribe/uat-preview", {
        headers: { "X-Forwarded-For": "1.2.3.4, 203.0.113.10, 34.111.0.5" },
      }),
      { params: Promise.resolve({ token: "uat-preview" }) },
    );
    expect(spoofedVisitor1.status).toBe(429);

    // Visitor 2 sharing the exact same GCLB IP (34.111.0.5) is NOT locked out
    const visitor2Res = await GET(
      new NextRequest("https://uat.one.hussh.ai/api/email/unsubscribe/uat-preview", {
        headers: { "X-Forwarded-For": "198.51.100.42, 34.111.0.5" },
      }),
      { params: Promise.resolve({ token: "uat-preview" }) },
    );
    expect(visitor2Res.status).toBe(200);
  });

  it("renders legacy 409 state UI and scrolls #email-updates / #activity-emails across deferred portal attach and reopen", async () => {
    navMocks.token = SAMPLE_UPDATES_TOKEN;
    global.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: "Legacy email link requires account check",
          code: "LEGACY_LINK",
          manageHref: "/one/profile/account#email-updates",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      ),
    ) as typeof fetch;

    render(<EmailUnsubscribePageClient />);
    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: /Manage email updates in your account/i,
        }),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByRole("link", { name: /Manage email preferences in Hussh One/i }),
    ).toHaveAttribute("href", "/one/profile/account#email-updates");

    // Simulate prewarmed detached RetainedProfileActivityPortal attaching after 2 animation frames
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const detachedHost = document.createElement("div");
    const emailUpdatesCard = document.createElement("section");
    emailUpdatesCard.id = "email-updates";
    const scrollEmailUpdates = vi.fn();
    emailUpdatesCard.scrollIntoView = scrollEmailUpdates;
    detachedHost.appendChild(emailUpdatesCard);

    window.location.hash = "#email-updates";
    const detach = attachEmailPreferenceAnchorScroll(window, document);

    // Frame 0 & Frame 1: detachedHost is not yet in document -> no premature scroll
    expect(scrollEmailUpdates).not.toHaveBeenCalled();
    const f1 = rafQueue.shift();
    f1?.(16);
    expect(scrollEmailUpdates).not.toHaveBeenCalled();

    // Frame 2 + startTransition attaches retainedHost into document
    document.body.appendChild(detachedHost);
    const f2 = rafQueue.shift();
    f2?.(32);
    expect(scrollEmailUpdates).toHaveBeenCalledTimes(1);
    expect(scrollEmailUpdates).toHaveBeenCalledWith({ block: "start" });

    // Legacy #activity-emails hash falls back to #email-updates when reopened
    window.location.hash = "#activity-emails";
    window.dispatchEvent(new CustomEvent(PROFILE_PANE_SHOWN_EVENT));
    expect(scrollEmailUpdates).toHaveBeenCalledTimes(2);

    detach();
    detachedHost.remove();
  });

  it("renders tier-specific copy and confirms 1-click unsubscribe for lifecycle reminder tokens", async () => {
    navMocks.token = SAMPLE_LIFECYCLE_TIER3_TOKEN;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(
          JSON.stringify({
            version: 1,
            unsubscribed: true,
            category: "lifecycle_tier3",
            manageHref: "/one/profile/account#email-updates",
            preview: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          version: 1,
          canUnsubscribe: true,
          category: "lifecycle_tier3",
          manageHref: "/one/profile/account#email-updates",
          preview: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    global.fetch = fetchMock as typeof fetch;

    const { unmount } = render(<EmailUnsubscribePageClient />);
    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: /Pause Hussh One action reminders\?/i,
        }),
      ).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Unsubscribe in one click/i }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: /Action reminders are paused/i,
        }),
      ).toBeInTheDocument();
    });
    unmount();

    navMocks.token = SAMPLE_LIFECYCLE_TIER4_TOKEN;
    global.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(
          JSON.stringify({
            version: 1,
            unsubscribed: true,
            category: "lifecycle_tier4",
            manageHref: "/one/profile/account#email-updates",
            preview: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          version: 1,
          canUnsubscribe: true,
          category: "lifecycle_tier4",
          manageHref: "/one/profile/account#email-updates",
          preview: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    render(<EmailUnsubscribePageClient />);
    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: /Pause Hussh One nudges and guides\?/i,
        }),
      ).toBeInTheDocument();
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Unsubscribe in one click/i }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: /Nudges and guides are paused/i,
        }),
      ).toBeInTheDocument();
    });
  });
});
