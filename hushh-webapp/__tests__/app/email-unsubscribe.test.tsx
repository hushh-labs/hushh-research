import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navMocks = vi.hoisted(() => ({
  token: "uat-preview",
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: navMocks.token }),
}));

import { GET, POST } from "@/app/api/email/unsubscribe/[token]/route";
import EmailUnsubscribePage, {
  generateStaticParams,
} from "@/app/email/unsubscribe/[token]/page";
import EmailUnsubscribePageClient from "@/app/email/unsubscribe/[token]/page-client";
import {
  isAnalyticsExemptRoute,
  isOnboardingAdmissionExemptRoute,
  isPublicEditorialOrLegalRoute,
  isPublicRoute,
} from "@/lib/navigation/routes";
import { resolveRouteId } from "@/lib/observability/route-map";
import {
  classifyEmailUnsubscribeToken,
  manageHrefForCategory,
} from "@/lib/services/email-unsubscribe-service";
import { proxy } from "@/proxy";

const SAMPLE_ACTIVITY_TOKEN = `${"a".repeat(64)}.12345678-1234-4234-8234-1234567890ab.${"b".repeat(64)}`;
const SAMPLE_UPDATES_TOKEN = `12345678-1234-4234-8234-1234567890ab.${"c".repeat(64)}`;
const SAMPLE_SUBSCRIPTION_TOKEN = `12345678-1234-4234-8234-1234567890ab.87654321-4321-4321-8321-ba0987654321.${"d".repeat(64)}`;
const SAMPLE_WELCOME_TOKEN = `welcome.${"e".repeat(64)}.${"f".repeat(64)}`;

describe("One-domain email unsubscribe flow", () => {
  const originalFetch = global.fetch;
  const originalCapBuild = process.env.CAPACITOR_BUILD;

  beforeEach(() => {
    navMocks.token = "uat-preview";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalCapBuild === undefined) {
      delete process.env.CAPACITOR_BUILD;
    } else {
      process.env.CAPACITOR_BUILD = originalCapBuild;
    }
    vi.restoreAllMocks();
  });

  it("classifies activity, updates, welcome, and preview tokens strictly", () => {
    expect(classifyEmailUnsubscribeToken("uat-preview")).toBe("preview");
    expect(classifyEmailUnsubscribeToken(SAMPLE_ACTIVITY_TOKEN)).toBe("activity");
    expect(classifyEmailUnsubscribeToken(SAMPLE_UPDATES_TOKEN)).toBe("updates");
    expect(classifyEmailUnsubscribeToken(SAMPLE_SUBSCRIPTION_TOKEN)).toBe("updates");
    expect(classifyEmailUnsubscribeToken(SAMPLE_WELCOME_TOKEN)).toBe("welcome");
    expect(classifyEmailUnsubscribeToken("../../etc/passwd")).toBeNull();
    expect(classifyEmailUnsubscribeToken("")).toBeNull();

    expect(manageHrefForCategory("activity")).toBe(
      "/one/profile/account#activity-emails",
    );
    expect(manageHrefForCategory("updates")).toBe(
      "/one/profile/account#email-updates",
    );
  });

  it("marks /email/unsubscribe/[token] public, analytics-exempt, and token-safe in route-map", () => {
    const path = `/email/unsubscribe/${SAMPLE_ACTIVITY_TOKEN}`;
    expect(isPublicRoute(path)).toBe(true);
    expect(isOnboardingAdmissionExemptRoute(path)).toBe(true);
    expect(isAnalyticsExemptRoute(path)).toBe(true);
    expect(isPublicEditorialOrLegalRoute(path)).toBe(true);
    expect(resolveRouteId(path)).toBe("email_unsubscribe");
    expect(resolveRouteId("/email/unsubscribe/")).toBe("email_unsubscribe");
  });

  it("rewrites RFC 8058 POST /email/unsubscribe/:token to /api/email/unsubscribe/:token in proxy", () => {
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

    const getReq = new NextRequest(
      `https://one.hussh.ai/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
      { method: "GET" },
    );
    const getRes = proxy(getReq);
    expect(getRes.headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("routes activity, welcome, and updates tokens server-to-server without exposing internal origins", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/one/plg/attempt-email/unsubscribe")) {
        return new Response("<p>ok</p>", { status: 200 });
      }
      if (url.includes("/api/account/welcome/unsubscribe")) {
        return new Response(JSON.stringify({ unsubscribed: true }), { status: 200 });
      }
      if (url.includes("/integrations/plg/email-unsubscribe/")) {
        return new Response(
          JSON.stringify(
            init?.method === "POST"
              ? { version: 1, unsubscribed: true }
              : { version: 1, canUnsubscribe: true },
          ),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });
    global.fetch = fetchSpy as typeof fetch;

    const activityPost = await POST(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_ACTIVITY_TOKEN}`,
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
      unsubscribed: true,
      category: "activity",
      manageHref: "/one/profile/account#activity-emails",
    });

    const updatesGet = await GET(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(updatesGet.status).toBe(200);
    await expect(updatesGet.json()).resolves.toMatchObject({
      canUnsubscribe: true,
      category: "updates",
      manageHref: "/one/profile/account#email-updates",
    });

    const welcomePost = await POST(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_WELCOME_TOKEN}`,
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
      unsubscribed: true,
      category: "welcome",
    });
  });

  it("supports Capacitor static params and renders 1-click confirmation UI", async () => {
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
