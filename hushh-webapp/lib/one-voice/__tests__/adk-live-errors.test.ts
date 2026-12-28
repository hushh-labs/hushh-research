import { afterEach, describe, expect, it, vi } from "vitest";

import { PodAdkLiveClient } from "@/lib/one-voice/adk-live-client";
import type { LiveSocket } from "@/lib/one-voice/live-client";
import { ApiService } from "@/lib/services/api-service";

function client(onClose = vi.fn(), WebSocketImpl?: new (url: string) => LiveSocket) {
  return new PodAdkLiveClient({
    podBaseUrl: "https://pod.example",
    userId: "owner",
    options: {
      ticket: vi.fn(),
      auth: () => ({ vaultOwnerToken: "test", conversationId: "one", client: "web" }),
      onFrame: vi.fn(),
      onClose,
      WebSocketImpl,
    },
  });
}

describe("private Voice admission", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [401, { code: "SANDBOX_CALLER_UNAUTHORIZED", message: "private details" }, "unauthorized"],
    [403, { detail: { code: "POD_VOICE_CONSENT_REQUIRED" } }, "consent_reapproval_required"],
    [403, { message: "POD_LIVE_CONSENT_REAPPROVAL_REQUIRED" }, "consent_reapproval_required"],
    [403, { detail: { code: "POD_VOICE_UNAVAILABLE" } }, "provider_unavailable"],
    [401, { code: "PRIVATE_AGENT_SIGN_IN_REQUIRED" }, "auth_missing"],
    [401, { detail: { code: "auth" } }, "auth_missing"],
    [401, { message: "private details VAULT_LOCKED" }, "unauthorized"],
    [403, "private details", "unauthorized"],
  ] as const)("handles HTTP %i with %j", async (status, body, reason) => {
    vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
    );
    await expect(client().connect()).rejects.toMatchObject({
      status,
      reason,
      ...(reason === "unauthorized" ? { code: "pod_admission_failed" } : {}),
      message: expect.not.stringMatching(/private details|POD_|SANDBOX_/),
    });
  });

  it("keeps an explicit Voice credential failure distinct from edge admission", async () => {
    vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
      Response.json({ detail: { code: "voice_session_auth_failed" } }, { status: 401 }),
    );
    await expect(client().connect()).rejects.toMatchObject({
      code: "voice_session_auth_failed",
      reason: "unauthorized",
    });
  });

  it("keeps a consent refusal raised before the pod POST actionable", async () => {
    const code = "POD_CHAT_AUTHORITY_UNAVAILABLE:403:POD_LIVE_CONSENT_REAPPROVAL_REQUIRED";
    vi.spyOn(ApiService, "ownerPodRequest").mockRejectedValueOnce(
      Object.assign(new Error("private details"), { code }),
    );
    await expect(client().connect()).rejects.toMatchObject({
      reason: "consent_reapproval_required",
      status: 403,
      message: expect.not.stringContaining("private details"),
    });
  });

  it.each([
    [1008, false, "unauthorized", "pod_admission_failed"],
    [1008, true, "provider_unavailable", "provider_unavailable"],
    [4003, true, "unauthorized", "pod_admission_failed"],
  ] as const)("classifies socket close %i after open=%s", async (code, opened, reason, label) => {
    vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
      new Response(JSON.stringify({ ticket: "test" })),
    );
    const onClose = vi.fn();
    class RefusedSocket implements LiveSocket {
      readyState = 1;
      bufferedAmount = 0;
      onopen: LiveSocket["onopen"] = null;
      onclose: LiveSocket["onclose"] = null;
      onerror = null;
      onmessage = null;
      send = vi.fn();
      close = vi.fn();

      constructor() {
        queueMicrotask(() => {
          if (opened) this.onopen?.(new Event("open"));
          this.onclose?.(new CloseEvent("close", { code, reason: "private details" }));
        });
      }
    }
    await expect(client(onClose, RefusedSocket).connect()).rejects.toMatchObject({
      reason,
      ...(reason === "unauthorized" ? { code: label } : {}),
      message: expect.not.stringContaining("private details"),
    });
    expect(onClose).toHaveBeenCalledWith(
      expect.objectContaining({ code, reason: label, resumable: false }),
    );
  });

  it("waits past 15s for a cold pod wake, then aborts a hanging mint at 60s with timeout", async () => {
    vi.useFakeTimers();
    try {
      let observedSignal: AbortSignal | undefined;
      vi.spyOn(ApiService, "ownerPodRequest").mockImplementationOnce(
        async (_url, options) => {
          observedSignal = options?.signal;
          return new Promise<Response>(() => {});
        },
      );
      const connecting = client().connect();
      const settled = connecting.catch((error) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(observedSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(45_000);
      const err = await settled;
      expect(err).toMatchObject({ reason: "timeout" });
      expect(observedSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
