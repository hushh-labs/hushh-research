import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  __resetSubagentEmailTouchForTests,
  __setSubagentTouchEnabledForTests,
  invalidateSubagentTouchCacheForOwner,
  resolveSubagentSlugFromAction,
  resolveSubagentSlugFromPathname,
  touchSubagentFromAction,
  touchSubagentFromPathname,
} from "@/lib/observability/subagent-email-touch-client";

const mocks = vi.hoisted(() => ({
  token: vi.fn(),
  fetch: vi.fn(),
  skipReviewerWrites: false,
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getFirebaseIdTokenForOwner: mocks.token,
    apiFetch: mocks.fetch,
  },
}));

vi.mock("@/lib/testing/native-test", async () => {
  const actual = await vi.importActual<typeof import("@/lib/testing/native-test")>(
    "@/lib/testing/native-test",
  );
  return {
    ...actual,
    shouldSkipReviewerBackgroundWritesForAutomation: () =>
      mocks.skipReviewerWrites || actual.shouldSkipReviewerBackgroundWritesForAutomation(),
  };
});

describe("subagent-email-touch-client", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    mocks.skipReviewerWrites = false;
    __resetSubagentEmailTouchForTests();
    __setSubagentTouchEnabledForTests(true);
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner("owner-1");
    mocks.token.mockReset().mockResolvedValue("firebase-id-token");
    mocks.fetch.mockReset();
  });

  afterEach(() => {
    mocks.skipReviewerWrites = false;
    __setSubagentTouchEnabledForTests(false);
    __resetSubagentEmailTouchForTests();
    publishValidatedAuthSessionOwner(null);
    vi.useRealTimers();
  });

  it("maps routes and incomplete/started/completed actions to canonical subagent slugs", () => {
    expect(resolveSubagentSlugFromPathname("/one/kai")).toBe("finance");
    expect(resolveSubagentSlugFromPathname("/one/email")).toBe("mail");
    expect(resolveSubagentSlugFromPathname("/one/location?view=people")).toBe("location");
    expect(resolveSubagentSlugFromPathname("/one/connect")).toBe("advisor");
    expect(resolveSubagentSlugFromPathname("/one/consent")).toBe("consent");
    expect(resolveSubagentSlugFromPathname("/one/pkm")).toBe("memory");
    expect(resolveSubagentSlugFromPathname("/one/wallet-card")).toBe("wallet");
    expect(resolveSubagentSlugFromPathname("/one/calendar")).toBe("calendar");
    expect(resolveSubagentSlugFromPathname("/one/career")).toBe("career");
    expect(resolveSubagentSlugFromPathname("/one/documents")).toBe("files");

    expect(resolveSubagentSlugFromAction("chat:agent_kai")).toBe("finance");
    expect(resolveSubagentSlugFromAction("observation:hushh_mail_send:started")).toBe("mail");
    expect(resolveSubagentSlugFromAction("agent:agent_connections")).toBe("advisor");
    expect(resolveSubagentSlugFromAction("agent:agent_nav")).toBe("consent");
  });

  it("enqueues once per owner+subagent and settles just after 1 minute", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === "/api/account/subagent-touch") {
        return new Response(
          JSON.stringify({
            queued: true,
            templateKey: "feature_finance",
            deliverAfterSeconds: 60,
            activityGeneration: "epoch-1",
            permissionGeneration: "perm-1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ sent: 1, suppressed: 0, uncertain: 0, skipped: 0 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    touchSubagentFromPathname("/one/kai", "owner-1");
    await vi.advanceTimersByTimeAsync(10);

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe("/api/account/subagent-touch");
    expect(JSON.parse(mocks.fetch.mock.calls[0]?.[1]?.body)).toEqual({ subagent: "finance" });

    // Repeat click/action on same subagent is deduplicated locally
    touchSubagentFromAction("chat:agent_kai", "owner-1");
    await vi.advanceTimersByTimeAsync(10);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // Settle fires just after 61.5s
    await vi.advanceTimersByTimeAsync(62_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch.mock.calls[1]?.[0]).toBe("/api/account/subagent-email/settle");
  });

  it("sends zero requests during read-only/bounded reviewer navigation or mismatched owner", async () => {
    mocks.skipReviewerWrites = true;

    // App-shell supplies explicit ownerId while reviewer write guard is active (`scope === null`)
    touchSubagentFromPathname("/one/kai", "owner-1");
    touchSubagentFromAction("chat:agent_kai", "owner-1");
    await vi.advanceTimersByTimeAsync(65_000);

    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();

    // Unvalidated session (`scope === null`) also sends zero requests
    mocks.skipReviewerWrites = false;
    publishValidatedAuthSessionOwner(null);
    touchSubagentFromPathname("/one/email", "owner-1");
    await vi.advanceTimersByTimeAsync(65_000);

    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();

    // Mismatched explicit owner sends zero requests
    publishValidatedAuthSessionOwner("owner-1");
    touchSubagentFromPathname("/one/email", "different-owner");
    await vi.advanceTimersByTimeAsync(65_000);

    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("aborts in-flight touch and delayed settle when scope invalidates across async boundaries", async () => {
    let resolveToken: ((value: string) => void) | null = null;
    mocks.token.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveToken = resolve;
        }),
    );

    touchSubagentFromPathname("/one/location", "owner-1");
    // Session switches before token resolves
    publishValidatedAuthSessionOwner("owner-2");
    resolveToken?.("stale-owner-token");
    await vi.advanceTimersByTimeAsync(50);

    expect(mocks.fetch).not.toHaveBeenCalled();

    // Now let touch succeed for owner-2, then invalidate scope before 61.5s settle fires
    mocks.token.mockReset().mockResolvedValue("owner-2-token");
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          queued: true,
          templateKey: "feature_location",
          deliverAfterSeconds: 60,
          activityGeneration: "epoch-2",
          permissionGeneration: "perm-2",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    touchSubagentFromPathname("/one/location", "owner-2");
    await vi.advanceTimersByTimeAsync(20);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // Session logout or reviewer guard before 61.5s settle aborts the delayed settle call
    publishValidatedAuthSessionOwner(null);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("does not tombstone opted_out_or_blocked so re-enabling Email updates revisits cleanly", async () => {
    let emailUpdatesEnabled = false;
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === "/api/account/subagent-touch") {
        if (!emailUpdatesEnabled) {
          return new Response(
            JSON.stringify({ queued: false, reason: "opted_out_or_blocked" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            queued: true,
            templateKey: "feature_finance",
            deliverAfterSeconds: 60,
            activityGeneration: "epoch-after-optin",
            permissionGeneration: "perm-after-optin",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ sent: 1, suppressed: 0, uncertain: 0, skipped: 0 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    // 1. Visit feature while Email updates is OFF -> server returns opted_out_or_blocked
    touchSubagentFromPathname("/one/kai", "owner-1");
    await vi.advanceTimersByTimeAsync(20);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("hushh:subagent-email-touch:v2:owner-1")).toBeNull();

    // 2. Owner re-enables Email updates and revisits `/one/kai` -> contacts server and queues guide
    emailUpdatesEnabled = true;
    invalidateSubagentTouchCacheForOwner("owner-1");
    touchSubagentFromPathname("/one/kai", "owner-1");
    await vi.advanceTimersByTimeAsync(20);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem("hushh:subagent-email-touch:v2:owner-1")).toContain(
      "finance",
    );

    await vi.advanceTimersByTimeAsync(62_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(mocks.fetch.mock.calls[2]?.[0]).toBe("/api/account/subagent-email/settle");
  });
});
