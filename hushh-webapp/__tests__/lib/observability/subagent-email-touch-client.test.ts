import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  __resetSubagentEmailTouchForTests,
  __setSubagentTouchEnabledForTests,
  resolveSubagentSlugFromAction,
  resolveSubagentSlugFromPathname,
  touchSubagentFromAction,
  touchSubagentFromPathname,
} from "@/lib/observability/subagent-email-touch-client";

const mocks = vi.hoisted(() => ({
  token: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getFirebaseIdTokenForOwner: mocks.token,
    apiFetch: mocks.fetch,
  },
}));

describe("subagent-email-touch-client", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    __resetSubagentEmailTouchForTests();
    __setSubagentTouchEnabledForTests(true);
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner("owner-1");
    mocks.token.mockReset().mockResolvedValue("firebase-id-token");
    mocks.fetch.mockReset();
  });

  afterEach(() => {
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
          JSON.stringify({ queued: true, templateKey: "feature_finance", deliverAfterSeconds: 60 }),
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
});
