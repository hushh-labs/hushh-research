import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const validate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/validate", () => ({ validateFirebaseToken: validate }));

describe("GET /api/vault/check database unavailable", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "development");
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  it("preserves upstream database-unavailable metadata", async () => {
    global.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: "Database is temporarily unavailable.",
          code: "DATABASE_UNAVAILABLE",
          hint: "Start the local backend with the proxy-aware launcher.",
        }),
        {
          status: 503,
          headers: { "content-type": "application/json" },
        }
      )
    ) as typeof fetch;

    const route = await import("../../app/api/vault/check/route");
    const request = new NextRequest("http://localhost:3000/api/vault/check?userId=test-user");
    const response = await route.GET(request);
    const payload = await response.json();

    expect(response.status).toBe(503);
    expect(payload.code).toBe("DATABASE_UNAVAILABLE");
    expect(payload.hint).toContain("proxy-aware launcher");
  });

  it("treats an upstream missing vault as a successful no-vault check", async () => {
    global.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ hasVault: false, error: "Vault not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })
    ) as typeof fetch;

    const route = await import("../../app/api/vault/check/route");
    const request = new NextRequest("http://localhost:3000/api/vault/check?userId=test-user");
    const response = await route.GET(request);
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({ hasVault: false });
  });
});

describe("GET /api/vault/check session cache", () => {
  const upstream = vi.fn<typeof fetch>();
  let get: typeof import("../../app/api/vault/check/route").GET;

  function check(token = "session-0", fresh = false, owner = "alice") {
    const url = new URL("http://localhost:3000/api/vault/check");
    url.searchParams.set("userId", owner);
    if (fresh) url.searchParams.set("fresh", "1");
    return get(new NextRequest(url, { headers: { Authorization: `Bearer ${token}` } }));
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(await import("@/lib/config"), "logSecurityEvent").mockImplementation(() => {});
    vi.stubEnv("PYTHON_API_URL", "https://primary.example.com");
    vi.stubGlobal("fetch", upstream);
    validate.mockResolvedValue({ valid: true, userId: "alice" });
    upstream.mockImplementation(async () => Response.json({ hasVault: true }));
    get = (await import("../../app/api/vault/check/route")).GET;
    expect(await (await check()).json()).toEqual({ hasVault: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    validate.mockReset();
    upstream.mockReset();
  });

  it("recovers a thrown refresh through 60 seconds without extending the TTL", async () => {
    upstream.mockRejectedValue(new Error("offline"));
    vi.setSystemTime(Date.now() + 60_000);
    const recovered = await check("session-0", true);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ hasVault: true, degraded: true });

    vi.setSystemTime(Date.now() + 1);
    expect((await check("session-0", true)).status).toBe(504);
  });

  it("recovers the same session after both attempts return 503", async () => {
    upstream.mockImplementation(async () => Response.json({}, { status: 503 }));
    const response = await check("session-0", true);
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hasVault: true, degraded: true });
  });

  it("isolates rotated tokens, other owners and backend changes", async () => {
    upstream.mockRejectedValue(new Error("offline"));
    expect((await check("session-1")).status).toBe(504);
    validate.mockResolvedValueOnce({ valid: true, userId: "bob" });
    expect((await check("session-0", false, "bob")).status).toBe(504);
    vi.stubEnv("PYTHON_API_URL", "https://secondary.example.com");
    expect((await check()).status).toBe(504);
  });

  it("does not recover a cached value when validation itself throws", async () => {
    validate.mockRejectedValueOnce(new Error("validator offline"));
    expect((await check()).status).toBe(504);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("evicts the oldest of 256 partitions on rotation and retains refreshed entries", async () => {
    for (let i = 1; i < 256; i++) {
      await check(`session-${i}`);
    }
    await check("session-0", true);
    await check("session-256");
    upstream.mockRejectedValue(new Error("offline"));
    expect((await check("session-1")).status).toBe(504);
    for (const token of ["session-0", "session-2", "session-256"]) {
      expect(await (await check(token)).json()).toEqual({ hasVault: true, cached: true });
    }
  });
});
