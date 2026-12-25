import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useRedeemReferralAttribution } from "@/lib/referral/use-redeem-referral-attribution";
import { useDailyAppActivity } from "@/lib/referral/use-daily-app-activity";
import { subscribeReferralPresenceEligibilityChanged } from "@/lib/referral/presence-eligibility-events";

const hookAuth = vi.hoisted(() => ({ user: { uid: "owner", getIdToken: vi.fn().mockResolvedValue("id-token") } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: hookAuth.user, loading: false }) }));

import { ReferralService } from "@/lib/services/referral-service";
import { ApiService } from "@/lib/services/api-service";
import {
  buildLoginHrefWithAttribution,
  captureInboundReferralAttribution,
  CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME,
  normalizeReferralSlug,
  resetInboundReferralResolutionCacheForTests,
} from "@/lib/referral/attribution-handoff";
import {
  clearBrowserCookie,
  clearPendingAttribution,
  DEFAULT_PENDING_ATTRIBUTION_TTL_MS,
  PENDING_ATTRIBUTION_COOKIE_NAME,
  readPendingAttribution,
  rememberPendingAttribution,
} from "@/lib/referral/pending-attribution";
import {
  CAMPAIGN_ATTRIBUTION_COOKIE_NAME,
  captureGrowthAttribution,
  readPendingCampaignAttribution,
} from "@/lib/observability/growth";

/**
 * Opening a referral link, and carrying the result through sign-in.
 *
 * Two properties matter more than the happy path:
 *
 *  1. `resolve` must be unauthenticated. There is no session when a referral
 *     link is opened -- that is the entire reason the attribution is recorded
 *     server-side before sign-in. Sending a bearer token here would mean the
 *     link only works for people who are already members.
 *  2. Only the opaque id is ever stored. Keeping the slug client-side would
 *     mean trusting a value the client can edit at bind time.
 */

function stubFetch(payload: unknown, status = 200) {
  return vi.spyOn(ApiService, "apiFetch").mockResolvedValue(
    new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function headerValue(init: RequestInit | undefined, name: string): string | null {
  const headers = init?.headers;
  if (!headers) return null;
  return new Headers(headers as HeadersInit).get(name);
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearPendingAttribution();
  clearBrowserCookie(CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME);
  clearBrowserCookie(CAMPAIGN_ATTRIBUTION_COOKIE_NAME);
  resetInboundReferralResolutionCacheForTests();
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearPendingAttribution();
  clearBrowserCookie(CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME);
  clearBrowserCookie(CAMPAIGN_ATTRIBUTION_COOKIE_NAME);
  resetInboundReferralResolutionCacheForTests();
  window.history.replaceState({}, "", "/");
});

it("preserves a pending attribution on network failure and redeems it on reconnect", async () => {
  rememberPendingAttribution("pending-id");
  const bind = vi.spyOn(ReferralService, "bind").mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ status: "bound" });
  let unmount = () => {};
  await act(async () => { ({ unmount } = renderHook(() => useRedeemReferralAttribution())); });
  expect(readPendingAttribution()).toBe("pending-id");
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(bind).toHaveBeenCalledTimes(2);
  expect(readPendingAttribution()).toBeNull();
  unmount();
});

it.each(["bound", "already_referred"] as const)("notifies owner presence after canonical attribution returns %s", async status => {
  rememberPendingAttribution("pending-id");
  vi.spyOn(ReferralService, "bind").mockResolvedValue({ status });
  const changed = vi.fn();
  const unsubscribe = subscribeReferralPresenceEligibilityChanged(changed);
  let unmount = () => {};
  try {
    await act(async () => { ({ unmount } = renderHook(() => useRedeemReferralAttribution())); });
    expect(changed).toHaveBeenCalledExactlyOnceWith("owner");
  } finally {
    unmount();
    unsubscribe();
  }
});

it("does not notify presence for an unavailable attribution bind", async () => {
  rememberPendingAttribution("pending-id");
  vi.spyOn(ReferralService, "bind").mockResolvedValue({ status: "unavailable" });
  const changed = vi.fn();
  const unsubscribe = subscribeReferralPresenceEligibilityChanged(changed);
  let unmount = () => {};
  try {
    await act(async () => { ({ unmount } = renderHook(() => useRedeemReferralAttribution())); });
    expect(changed).not.toHaveBeenCalled();
  } finally {
    unmount();
    unsubscribe();
  }
});

it("records server attendance on resume even when the device calendar is behind", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-13T12:00:00Z"));
  const record = vi.spyOn(ReferralService, "recordAppOpen").mockResolvedValue({
    activity_date: "2026-10-14", timezone: "Asia/Kolkata", server_now: "2026-10-14T12:00:00Z", next_day_at: "2026-10-14T18:30:00Z",
  });
  let unmount = () => {};
  try {
    await act(async () => { ({ unmount } = renderHook(() => useDailyAppActivity(hookAuth.user as Parameters<typeof useDailyAppActivity>[0], vi.fn()))); });
    expect(record).toHaveBeenCalledTimes(1);
    // The next server day arrives while the device still reports the old recorded day.
    vi.setSystemTime(new Date("2026-10-14T12:00:00Z"));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(record).toHaveBeenCalledTimes(2);
  } finally { unmount(); vi.useRealTimers(); }
});

it("keeps invalid server day boundaries on the bounded retry interval", async () => {
  vi.useFakeTimers();
  const record=vi.spyOn(ReferralService,"recordAppOpen").mockResolvedValue({activity_date:"2026-10-14",timezone:"Asia/Kolkata",server_now:"invalid",next_day_at:"invalid"});
  const hook=renderHook(()=>useDailyAppActivity(hookAuth.user as Parameters<typeof useDailyAppActivity>[0],vi.fn()));
  try {
    await act(async()=>{});
    await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
    expect(record).toHaveBeenCalledTimes(1);
    await act(async()=>{await vi.advanceTimersByTimeAsync(59000);});
    expect(record).toHaveBeenCalledTimes(2);
  } finally {hook.unmount();vi.useRealTimers();}
});

describe("ReferralService.resolve", () => {
  it("is unauthenticated, because the visitor has no session yet", async () => {
    const spy = stubFetch({ status: "created", attribution_id: "att-1" });
    await ReferralService.resolve("ankit-g6z9", "/r/ankit-g6z9");

    const [path, init] = spy.mock.calls[0];
    expect(path).toBe("/api/one/referrals/resolve");
    expect(headerValue(init, "Authorization")).toBeNull();
  });

  it("sends the slug and the landing route it was opened from", async () => {
    const spy = stubFetch({ status: "created", attribution_id: "att-1" });
    await ReferralService.resolve("ankit-g6z9", "/r/ankit-g6z9");

    const body = JSON.parse(String(spy.mock.calls[0][1]?.body ?? "{}"));
    expect(body).toEqual({ slug: "ankit-g6z9", landing_route: "/r/ankit-g6z9" });
  });

  it("passes an unavailable slug through as a state, not an error", async () => {
    // An unknown, disabled or retired slug all answer the same way, and none of
    // them should look like a broken page to the person who tapped the link.
    stubFetch({ status: "unavailable" });
    await expect(ReferralService.resolve("nope-0000")).resolves.toEqual({
      status: "unavailable",
    });
  });
});

describe("ReferralService.bind", () => {
  it("carries the ID token, because binding is about the caller's own account", async () => {
    const spy = stubFetch({ status: "bound" });
    await ReferralService.bind({ idToken: "id-token-abc", attributionId: "att-1" });

    const [path, init] = spy.mock.calls[0];
    expect(path).toBe("/api/one/referrals/bind");
    expect(headerValue(init, "Authorization")).toBe("Bearer id-token-abc");
    expect(JSON.parse(String(init?.body ?? "{}"))).toEqual({
      attribution_id: "att-1",
    });
  });
});

describe("the pending attribution handle", () => {
  it("round-trips the opaque id and nothing else", () => {
    rememberPendingAttribution("att-abc-123");
    expect(readPendingAttribution()).toBe("att-abc-123");

    // Never the slug, never the referrer: the whole stored payload is the id.
    const everythingStored = JSON.stringify(window.localStorage);
    expect(everythingStored).toContain("att-abc-123");
    expect(everythingStored).not.toContain("ankit-g6z9");
  });

  it("is cleared once redeemed, so it can never be redeemed twice", () => {
    rememberPendingAttribution("att-abc-123");
    clearPendingAttribution();
    expect(readPendingAttribution()).toBeNull();
  });

  it("refuses to store an empty handle", () => {
    expect(rememberPendingAttribution("")).toBe(false);
    expect(rememberPendingAttribution("   ")).toBe(false);
    expect(readPendingAttribution()).toBeNull();
  });

  it("survives localStorage being unavailable by falling back to first-party cookie, and fails safe when all stores are blocked", () => {
    // Private mode, a full quota, or a browser configured to block site data.
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("SecurityError");
      });

    // First-party cookie still carries the opaque handle when web storage throws.
    expect(rememberPendingAttribution("att-cookie-fallback")).toBe(true);
    expect(readPendingAttribution()).toBe("att-cookie-fallback");
    clearPendingAttribution();
    expect(readPendingAttribution()).toBeNull();

    // When cookies are also blocked, losing the handle never throws or breaks sign-in.
    const cookieDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => {
        throw new Error("CookieBlocked");
      },
      set: () => {
        throw new Error("CookieBlocked");
      },
    });
    try {
      expect(rememberPendingAttribution("att-1")).toBe(false);
      expect(readPendingAttribution()).toBeNull();
      expect(() => clearPendingAttribution()).not.toThrow();
    } finally {
      if (cookieDescriptor) {
        Object.defineProperty(document, "cookie", cookieDescriptor);
      } else {
        delete (document as unknown as Record<string, unknown>).cookie;
      }
      setItem.mockRestore();
      getItem.mockRestore();
    }
  });

  it("enforces local expiry and clears stale handles automatically", () => {
    const t0 = 1_700_000_000_000;
    rememberPendingAttribution("att-expiring", { ttlMs: 1_000, nowMs: t0 });
    expect(readPendingAttribution(t0 + 500)).toBe("att-expiring");
    expect(readPendingAttribution(t0 + 1_000)).toBeNull();
    // Stale value was purged across storage and cookies.
    expect(readPendingAttribution(t0 + 500)).toBeNull();
    expect(DEFAULT_PENDING_ATTRIBUTION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });
});

describe("cross-surface referral and campaign attribution handoff", () => {
  it("normalizes canonical referral slugs and rejects invalid or reserved ones", () => {
    expect(normalizeReferralSlug("Ankit-G6Z9")).toBe("ankit-g6z9");
    expect(normalizeReferralSlug("ABCD1234")).toBe("abcd1234");
    expect(normalizeReferralSlug("ab")).toBeNull();
    expect(normalizeReferralSlug("bad!!!")).toBeNull();
    expect(normalizeReferralSlug("admin")).toBeNull();
    expect(normalizeReferralSlug("login")).toBeNull();
  });

  it("resolves ?ref= forwarded from www.hussh.si with UTM source and campaign", async () => {
    const resolve = vi
      .spyOn(ReferralService, "resolve")
      .mockResolvedValue({ status: "created", attribution_id: "att-www-1" });
    window.history.replaceState(
      {},
      "",
      "/?ref=Ankit-G6Z9&utm_source=instagram&utm_medium=bio&utm_campaign=launch",
    );
    captureGrowthAttribution("/");

    const id = await captureInboundReferralAttribution("/", window.location.search);
    expect(id).toBe("att-www-1");
    expect(readPendingAttribution()).toBe("att-www-1");
    expect(resolve).toHaveBeenCalledExactlyOnceWith("ankit-g6z9", "/", {
      source: "instagram",
      campaign: "launch",
    });
  });

  it("hydrates ?att= on /login after an in-app browser -> Safari/Chrome handoff", async () => {
    const resolve = vi.spyOn(ReferralService, "resolve");
    const id = await captureInboundReferralAttribution(
      "/login",
      "?redirect=%2Fone&att=att-safari-1&utm_source=instagram&utm_campaign=bio",
    );
    expect(id).toBe("att-safari-1");
    expect(readPendingAttribution()).toBe("att-safari-1");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("reads cross-subdomain hussh_attribution cookie as a fallback when URL has no ref", async () => {
    document.cookie = `${CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME}=${encodeURIComponent(
      "ref=friend-7k4m&utm_source=x&utm_campaign=bio",
    )}; Path=/`;
    const resolve = vi
      .spyOn(ReferralService, "resolve")
      .mockResolvedValue({ status: "created", attribution_id: "att-cookie-1" });

    const id = await captureInboundReferralAttribution("/", "");
    expect(id).toBe("att-cookie-1");
    expect(resolve).toHaveBeenCalledExactlyOnceWith("friend-7k4m", "/", {
      source: "x",
      campaign: "bio",
    });
  });

  it("builds /login href carrying opaque att and UTMs without exposing the raw slug", () => {
    window.history.replaceState(
      {},
      "",
      "/?ref=private-slug&utm_source=instagram&utm_medium=bio&utm_campaign=launch",
    );
    captureGrowthAttribution("/");
    rememberPendingAttribution("att-opaque-9");

    const loginHref = buildLoginHrefWithAttribution("/login?redirect=%2Fone");
    const parsed = new URL(loginHref, "https://one.hussh.si");
    expect(parsed.pathname).toBe("/login");
    expect(parsed.searchParams.get("redirect")).toBe("/one");
    expect(parsed.searchParams.get("att")).toBe("att-opaque-9");
    expect(parsed.searchParams.get("ref")).toBeNull();
    expect(parsed.searchParams.get("utm_source")).toBe("instagram");
    expect(parsed.searchParams.get("utm_medium")).toBe("bio");
    expect(parsed.searchParams.get("utm_campaign")).toBe("launch");
  });

  it("binds first-touch campaign attribution server-side after sign-in and clears pending state", async () => {
    window.history.replaceState(
      {},
      "",
      "/?utm_source=instagram&utm_medium=bio&utm_campaign=social_launch&utm_content=reel_1&utm_term=private_ai",
    );
    captureGrowthAttribution("/");
    expect(readPendingCampaignAttribution("owner")).not.toBeNull();

    const bindCampaign = vi
      .spyOn(ReferralService, "bindCampaignAttribution")
      .mockResolvedValue({ status: "bound" });

    let unmount = () => {};
    await act(async () => {
      ({ unmount } = renderHook(() => useRedeemReferralAttribution()));
    });

    expect(bindCampaign).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        idToken: "id-token",
        utmSource: "instagram",
        utmMedium: "bio",
        utmCampaign: "social_launch",
        utmContent: "reel_1",
        utmTerm: "private_ai",
        landingRoute: "/",
      }),
    );
    expect(readPendingCampaignAttribution("owner")).toBeNull();
    expect(document.cookie).not.toContain(PENDING_ATTRIBUTION_COOKIE_NAME);
    unmount();
  });

  it("retains campaign attribution on unavailable response and retries on reconnect", async () => {
    window.history.replaceState({}, "", "/?utm_source=linkedin&utm_campaign=bio");
    captureGrowthAttribution("/");

    const bindCampaign = vi
      .spyOn(ReferralService, "bindCampaignAttribution")
      .mockResolvedValueOnce({ status: "unavailable" })
      .mockResolvedValueOnce({ status: "bound" });

    let unmount = () => {};
    await act(async () => {
      ({ unmount } = renderHook(() => useRedeemReferralAttribution()));
    });
    expect(readPendingCampaignAttribution("owner")).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(bindCampaign).toHaveBeenCalledTimes(2);
    expect(readPendingCampaignAttribution("owner")).toBeNull();
    unmount();
  });
});
