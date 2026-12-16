import { describe, expect, it, vi, afterEach } from "vitest";

import { ReferralService } from "@/lib/services/referral-service";
import { ApiService } from "@/lib/services/api-service";
import { resolveAppEnvironment } from "@/lib/app-env";
import { referralInviteUrl } from "@/lib/referral/invite-url";

/**
 * The request itself, not the component that triggers it.
 *
 * This file exists because of a real defect. The panel's component test mocks
 * `ReferralService.getSummary` outright, so it stayed green while the shipped
 * service sent no Authorization header at all and every load on UAT answered
 * 401 -- rendered to the user as "Unable to load". A mocked collaborator cannot
 * test the collaborator.
 *
 * So this asserts one layer lower: what actually goes out on the wire.
 */

function stubFetch(payload: unknown = { joined_count: 0 }) {
  return vi.spyOn(ApiService, "apiFetch").mockImplementation(async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
}

function headerValue(init: RequestInit | undefined, name: string): string | null {
  const headers = init?.headers;
  if (!headers) return null;
  return new Headers(headers as HeadersInit).get(name);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("ReferralService.getSummary", () => {
  it.each(["uat.one.hussh.si", "dev.one.hussh.si", "one.hussh.si"])("keeps trusted browser lane %s when the real environment resolver has only its production fallback", host => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "");
    vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_ENV", "");
    vi.stubEnv("NEXT_PUBLIC_ENVIRONMENT_MODE", "");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubGlobal("window", { location: new URL(`https://${host}`) });
    expect(resolveAppEnvironment()).toBe("production");
    expect(referralInviteUrl(`https://${host.replace("hussh.si", "hushh.ai")}/r/safe-slug`)).toBe(`https://${host}/r/safe-slug`);
    const other = host.startsWith("uat.") ? "one.hussh.si" : "uat.one.hussh.si";
    expect(referralInviteUrl(`https://${other}/r/safe-slug`)).toBeNull();
  });
  it("clears only the authenticated owner's handle without a supplied owner identifier", async () => {
    const spy = stubFetch({ handle: null });
    await expect(ReferralService.clearHandle({ idToken: "owner-token" })).resolves.toEqual({ handle: null });
    const [path, init] = spy.mock.calls[0];
    expect(path).toBe("/api/one/referrals/handle");
    expect(init?.method).toBe("DELETE");
    expect(headerValue(init, "Authorization")).toBe("Bearer owner-token");
    expect(init?.body).toBeUndefined();
  });
  it("estimates challenge transit without counting server processing twice", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValueOnce(1000).mockReturnValueOnce(5000);
    stubFetch({ active: true, server_processing_ms: 3000, server_now: "2026-10-16T10:00:00Z" });
    const result = await ReferralService.getChallenge({ idToken: "owner" });
    expect(result.received_at_monotonic).toBe(5000);
    expect(result.estimated_transit_ms).toBe(500);
    expect(result.server_now).toBe("2026-10-16T10:00:00Z");
    now.mockRestore();
  });
  it("rejects a stale server contract instead of guessing joined referrals or Coins", async () => {
    const spy = stubFetch({qualified_count:0,in_progress_count:2});
    await expect(ReferralService.getSummary({idToken:"owner"})).rejects.toThrow("Joined referral totals");
    spy.mockRestore();
    stubFetch({points:50,coins:0});
    await expect(ReferralService.getPoints({idToken:"owner"})).rejects.toThrow("Lifetime Coins");
  });
  it("rejects inherited circles and sends an explicit dashboard visit signal", async () => {
    const spy=stubFetch({circle_id:"genealogy",rank:7,teams:[{rank:7}]});
    await expect(ReferralService.getCircleSelection({idToken:"owner"})).rejects.toThrow("membership is unavailable");
    await expect(ReferralService.getCircleLeaderboard({idToken:"owner"})).rejects.toThrow("standings are unavailable");
    await ReferralService.recordAppOpen({idToken:"owner"});
    const [,init]=spy.mock.calls.at(-1)!;
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({surface:"referral_dashboard"});
  });
  it("revokes the presented referral link with authenticated owner authority", async () => {
    const payload = { slug: "new-link", link_open_count: 0, qualified_count: 3 };
    const spy = stubFetch(payload);
    await expect(ReferralService.rotateShareLink({ idToken: "owner-token", slug: "old-link" })).resolves.toEqual(payload);
    const [path, init] = spy.mock.calls[0];
    expect(path).toBe("/api/one/referrals/rotate");
    expect(init?.method).toBe("POST");
    expect(headerValue(init, "Authorization")).toBe("Bearer owner-token");
    expect(JSON.parse(String(init?.body))).toEqual({ slug: "old-link" });
  });
  it("carries the caller's Firebase ID token as a bearer token", async () => {
    const spy = stubFetch();
    await ReferralService.getSummary({ idToken: "id-token-abc" });

    const [, init] = spy.mock.calls[0];
    expect(headerValue(init, "Authorization")).toBe("Bearer id-token-abc");
  });

  it("asks the referral summary endpoint, through the One proxy", async () => {
    const spy = stubFetch();
    await ReferralService.getSummary({ idToken: "t" });

    const [path, init] = spy.mock.calls[0];
    expect(path).toBe("/api/one/referrals/summary");
    expect(init?.method).toBe("GET");
  });

  it("preserves server totals while sharing through the trusted same-environment .si domain", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    const payload = {
      slug: "ankit-7k4m",
      link: "https://uat.one.hushh.ai/r/ankit-7k4m",
      qualified_count: 3,
      joined_count: 5,
      in_progress_count: 2,
      under_review_count: 0,
      required_active_minutes: 15,
      new_users_only: true,
      referrals: [],
    };
    stubFetch(payload);

    // No client-side derivation, no defaulting, no recomputation: whatever the
    // server decided is what the screen is handed.
    await expect(ReferralService.getSummary({ idToken: "t" })).resolves.toEqual(
      { ...payload, link: "https://uat.one.hussh.si/r/ankit-7k4m" },
    );
  });

  it.each(["https://evil.example/r/safe-slug", "https://one.hussh.si/r/safe-slug", "https://user:secret@uat.one.hussh.si/r/safe-slug", "http://uat.one.hussh.si/r/safe-slug", "https://uat.one.hussh.si/r/safe-slug?redirect=evil"])("does not expose an untrusted or cross-environment invite: %s", async link => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    stubFetch({ joined_count: 2, link });
    await expect(ReferralService.getSummary({ idToken: "owner" })).resolves.toMatchObject({ joined_count: 2, link: "" });
  });

  it("never puts the token anywhere but the Authorization header", async () => {
    const spy = stubFetch();
    await ReferralService.getSummary({ idToken: "secret-token" });

    const [path, init] = spy.mock.calls[0];
    expect(path).not.toContain("secret-token");
    expect(String(init?.body ?? "")).not.toContain("secret-token");
  });
});
