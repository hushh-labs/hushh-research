// @vitest-environment-options {"url":"https://uat.one.hussh.ai"}
import { webcrypto } from "node:crypto";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { ApiService } from "@/lib/services/api-service";
import { ownerPodRequest } from "@/lib/services/pod-app-access";
import { replayCaseIds, replayFirstTool, useFirstToolReplayVault } from "@/lib/services/pod-first-tool-replay";

const pod = vi.hoisted(() => ({
  loadPinnedEndpoint: vi.fn(),
  currentPodConnection: vi.fn(),
  refreshEndpointFromHub: vi.fn(),
  getVaultKey: vi.fn(),
  native: vi.fn(),
}));

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return { ...actual, Capacitor: { ...actual.Capacitor, isNativePlatform: pod.native } };
});
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn() } }));
vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getCurrentUser: () => ({ uid: "owner" }) },
}));
vi.mock("@/lib/services/owner-pod-endpoint", () => pod);
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: true, getVaultKey: pod.getVaultKey }),
}));

const pin = {
  url: "https://pod.example.test", environment: "uat", verificationVersion: 1,
  hushhId: "ha1_owner", endpointVersion: 2, podKeyId: "podk_1",
};
const session = { session: "pst1.test", role: "app", scopes: ["pod.status", "pkm.read"] };
const receipt = {
  schema: "one.uat.first_tool.v1", case_id: "calendar.week_summary", attempt: 1,
  model: "gemini-4-hydrogen", image_tag: "uat-" + "1".repeat(40) + "-123-2",
  revision: "pod-001-xyz", roster_sha256: "f".repeat(64),
  case_inputs_sha256: "d9402e5b9981bd72fbe828cb3084f586c0cf07020bfe4461472e9e9b9ed1c579",
  first_tool: "run_app_action:calendar.list", tools_executed: 0, synthetic: true,
  request_id: "0".repeat(32),
};
const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json(receipt));
const replay = (signal = new AbortController().signal) =>
  replayFirstTool(receipt.case_id, 1, receipt.image_tag, signal);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
  vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_ENV", "");
  vi.stubEnv("NEXT_PUBLIC_ENVIRONMENT_MODE", "");
  publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 1 });
  pod.native.mockReturnValue(false);
  pod.getVaultKey.mockReturnValue("ab".repeat(32));
  pod.loadPinnedEndpoint.mockResolvedValue(pin);
  pod.currentPodConnection.mockResolvedValue({ endpoint: pin, session });
  vi.mocked(ApiService.ownerPodRequest).mockImplementation((path, init, _, onChatAdmission, expected, isCurrent) =>
    ownerPodRequest(path, init ?? {}, {
      transport: async () => ({ hub: vi.fn(), direct: vi.fn() }),
      fetch: send, onChatAdmission, isCurrent,
    }, expected));
  renderHook(useFirstToolReplayVault);
});

afterEach(() => {
  cleanup();
  publishValidatedAuthSessionPrincipal(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("owner UAT replay", () => {
  it("sends only the fixture identifier and attempt once with the derived chat key", async () => {
    await expect(replay()).resolves.toEqual(receipt);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(pin.url + "/api/one/pod/first-tool-replay", expect.objectContaining({
      method: "POST", redirect: "error", credentials: "omit", authRefreshRetry: "never",
      body: JSON.stringify({ case_id: receipt.case_id, attempt: 1 }),
      headers: {
        "Content-Type": "application/json", Authorization: "Bearer pst1.test",
        "X-Hussh-Chat-Key": expect.stringMatching(/^hck1\.[a-f0-9]{64}$/),
      },
    }));
  });

  it.each(["deadline", "caller"])("uses the actual web transport with a replay-only deadline (%s)", async (mode) => {
    const { ApiService: realApi, webFetchTimeoutMsForPath } =
      await vi.importActual<typeof import("@/lib/services/api-service")>("@/lib/services/api-service");
    vi.spyOn(realApi, "getFirebaseIdTokenForOwner").mockResolvedValue(undefined);
    vi.mocked(ApiService.ownerPodRequest).mockImplementationOnce(realApi.ownerPodRequest.bind(realApi));
    const url = pin.url + "/api/one/pod/first-tool-replay";
    expect(webFetchTimeoutMsForPath(url)).toBe(60_000);
    vi.useFakeTimers();
    const caller = new AbortController();
    let started!: (signal: AbortSignal) => void;
    const dispatched = new Promise<AbortSignal>(resolve => { started = resolve; });
    const fetchStub = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      const signal = init.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      started(signal);
    }));
    vi.stubGlobal("fetch", fetchStub);
    const pending = replay(caller.signal);
    const signal = await Promise.race([dispatched, pending.then(() => { throw new Error("Unexpected reply"); })]);
    expect(fetchStub).toHaveBeenCalledWith(url, expect.objectContaining({ method: "POST" }));
    const rejected = expect(pending).rejects.toThrow(
      mode === "deadline" ? "FIRST_TOOL_REPLAY_UNAVAILABLE" : "Replay cancelled",
    );
    if (mode === "deadline") {
      await vi.advanceTimersByTimeAsync(99_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.reason.name).toBe("TimeoutError");
      expect(caller.signal.aborted).toBe(false);
    } else {
      caller.abort();
      expect(signal.reason).toBe(caller.signal.reason);
    }
    await rejected;
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("exposes exactly the frozen fixture IDs", () => {
    expect(new Set(replayCaseIds).size).toBe(76);
    expect(Object.isFrozen(replayCaseIds)).toBe(true);
  });

  it("never continues under a replacement owner, including after a remount", async () => {
    cleanup();
    const view = renderHook(useFirstToolReplayVault);
    const signal = new AbortController().signal;
    send.mockImplementationOnce(async () => {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "replacement", accountGeneration: 2 });
      return Response.json(receipt);
    });
    await expect(replay(signal)).rejects.toThrow();
    view.rerender();
    await expect(replay()).rejects.toThrow();
    view.unmount();
    renderHook(useFirstToolReplayVault);
    await expect(replay(signal)).rejects.toThrow();
    expect(ApiService.ownerPodRequest).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("accepts a null prediction on attempt two", async () => {
    const second = { ...receipt, first_tool: null, attempt: 2, revision: "Pod_1.2-xyz" };
    send.mockResolvedValueOnce(Response.json(second));
    await expect(replayFirstTool(receipt.case_id, 2, receipt.image_tag, new AbortController().signal))
      .resolves.toEqual(second);
  });

  it("does not refresh or repeat a rejected request or expose the error body", async () => {
    send.mockResolvedValueOnce(Response.json({ detail: "private" }, { status: 401 }));
    await expect(replay()).rejects.toThrow(/^FIRST_TOOL_REPLAY_UNAVAILABLE$/);
    expect(send).toHaveBeenCalledTimes(1);
    expect(pod.currentPodConnection).toHaveBeenCalledTimes(1);
    expect(pod.refreshEndpointFromHub).not.toHaveBeenCalled();
  });

  it.each([
    { prompt: "private" }, { attempt: 2 }, { case_id: "drive.browse_live_files" },
    { image_tag: receipt.image_tag + "1" }, { model: "other" }, { synthetic: false },
    { tools_executed: 1 }, { first_tool: "untrusted text" }, { request_id: "invalid" },
    { roster_sha256: null }, { case_inputs_sha256: "1".repeat(64) }, { revision: "" },
  ])("discards invalid or unbound receipts %#", async (change) => {
    send.mockResolvedValueOnce(Response.json({ ...receipt, ...change }));
    await expect(replay()).rejects.toThrow("FIRST_TOOL_REPLAY_INVALID");
  });

  it.each(["native", "build", "origin", "conflict", "locked", "unmounted", "aborted"])(
    "refuses %s before admission", async (reason) => {
      const controller = new AbortController();
      if (reason === "native") pod.native.mockReturnValue(true);
      if (reason === "build") vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
      if (reason === "origin") vi.stubGlobal("location", new URL("https://uat.one.hussh.ai.example.test"));
      if (reason === "conflict") vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_ENV", "development");
      if (reason === "locked") pod.getVaultKey.mockReturnValue(null);
      if (reason === "unmounted") cleanup();
      if (reason === "aborted") controller.abort();
      await expect(replay(controller.signal)).rejects.toThrow();
      expect(ApiService.ownerPodRequest).not.toHaveBeenCalled();
    },
  );

  it.each(["query", "method", "extra", "key"])("blocks a direct %s override", async (reason) => {
    const path = "first-tool-replay" + (reason === "query" ? "?model=other" : "");
    await expect(ApiService.ownerPodRequest(path, {
      method: reason === "method" ? "GET" : "POST",
      headers: { "X-Hussh-Chat-Key": reason === "key" ? "" : "hck1." + "0".repeat(64) },
      body: JSON.stringify({
        case_id: receipt.case_id, attempt: 1, ...(reason === "extra" ? { prompt: "other" } : {}),
      }),
    })).rejects.toThrow("POD_APP_ROUTE_REFUSED");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects caller data and unknown cases before admission", async () => {
    const signal = new AbortController().signal;
    await expect(replayFirstTool("calendar.anything", 1, receipt.image_tag, signal)).rejects.toThrow();
    await expect(replayFirstTool(receipt.case_id, 3 as 1, receipt.image_tag, signal)).rejects.toThrow();
    await expect(replayFirstTool(receipt.case_id, 1, "prod", signal)).rejects.toThrow();
    expect(ApiService.ownerPodRequest).not.toHaveBeenCalled();
  });

  it.each(["pin", "environment", "version", "role", "pkm.read", "pod.status", "epoch"])(
    "requires verified pin, current owner and scoped app admission (%s)", async (reason) => {
      if (reason === "pin") pod.loadPinnedEndpoint.mockResolvedValue(null);
      pod.currentPodConnection.mockImplementation(async () => {
        if (reason === "epoch") advanceVaultSessionEpoch();
        return {
          endpoint: { ...pin, environment: reason === "environment" ? "production" : "uat",
            endpointVersion: reason === "version" ? 3 : 2 },
          session: { ...session, role: reason === "role" ? "agent" : "app",
            scopes: session.scopes.filter(scope => scope !== reason) },
        };
      });
      await expect(replay()).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(["owner", "epoch", "abort"])("drops a late response after %s change", async (reason) => {
    const controller = new AbortController();
    send.mockImplementationOnce(async () => {
      if (reason === "owner") publishValidatedAuthSessionPrincipal(null);
      if (reason === "epoch") advanceVaultSessionEpoch();
      if (reason === "abort") controller.abort();
      return Response.json(receipt);
    });
    await expect(replay(controller.signal)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });
});
