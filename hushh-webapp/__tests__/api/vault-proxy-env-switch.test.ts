import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { validateFirebaseTokenMock } = vi.hoisted(() => ({
  validateFirebaseTokenMock: vi.fn(),
}));

vi.mock("@/lib/auth/validate", () => ({
  validateFirebaseToken: validateFirebaseTokenMock,
}));

vi.mock("@/lib/config", () => ({
  devAuthBypassAllowed: () => false,
  logSecurityEvent: vi.fn(),
}));

import { GET as getVaultCheck } from "@/app/api/vault/check/route";
import { POST as postVaultStatus } from "@/app/api/vault/status/route";

describe("vault proxy env-switch and caching safeguards", () => {
  beforeEach(() => {
    validateFirebaseTokenMock.mockReset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never caches 401 responses on /api/vault/status and differentiates consent tokens", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: "Invalid or expired consent token." }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ totalActive: 1, total: 1, domains: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const makeReq = (consentToken: string) =>
      new NextRequest("https://stage.one.hussh.ai/api/vault/status", {
        method: "POST",
        headers: {
          authorization: "Bearer prod-firebase-jwt",
          "content-type": "application/json",
        },
        body: JSON.stringify({ userId: "prod-user-1", consentToken }),
      });

    const first = await postVaultStatus(makeReq("HCT:stale-uat-token"));
    expect(first.status).toBe(401);

    const second = await postVaultStatus(makeReq("HCT:fresh-prod-token"));
    expect(second.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns 503 when auth validation is unavailable, 403 on UID mismatch, and never caches hasVault=false", async () => {
    validateFirebaseTokenMock.mockResolvedValueOnce({
      valid: false,
      error: "Auth backend timeout",
      unavailable: true,
    });
    const unavailableResp = await getVaultCheck(
      new NextRequest("https://stage.one.hussh.ai/api/vault/check?userId=user-new", {
        headers: { Authorization: "Bearer token-1" },
      }),
    );
    expect(unavailableResp.status).toBe(503);

    validateFirebaseTokenMock.mockResolvedValueOnce({
      valid: true,
      userId: "other-user",
    });
    const forbiddenResp = await getVaultCheck(
      new NextRequest("https://stage.one.hussh.ai/api/vault/check?userId=user-new", {
        headers: { Authorization: "Bearer token-2" },
      }),
    );
    expect(forbiddenResp.status).toBe(403);

    validateFirebaseTokenMock.mockResolvedValue({
      valid: true,
      userId: "user-new",
    });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ hasVault: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ hasVault: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const firstCheck = await getVaultCheck(
      new NextRequest("https://stage.one.hussh.ai/api/vault/check?userId=user-new", {
        headers: { Authorization: "Bearer token-3" },
      }),
    );
    expect(firstCheck.status).toBe(200);
    expect(await firstCheck.json()).toEqual({ hasVault: false });

    const secondCheck = await getVaultCheck(
      new NextRequest("https://stage.one.hussh.ai/api/vault/check?userId=user-new", {
        headers: { Authorization: "Bearer token-3" },
      }),
    );
    expect(secondCheck.status).toBe(200);
    expect(await secondCheck.json()).toEqual({ hasVault: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
