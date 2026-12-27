import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
/** Direct owner turns never retry private work on the hub after a named failure. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSseResponse } from "../utils/test-helpers";

const capacitorMocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => false),
  getPlatform: vi.fn(() => "web"),
  request: vi.fn(),
  getIdToken: vi.fn(),
}));

const streamBridge = vi.hoisted(() => ({
  addListener: vi.fn(),
  open: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("@/lib/capacitor/stream", () => ({
  HUSHH_STREAM_EVENT: "hushhStreamEvent",
  HushhStream: streamBridge,
}));

const ownerPodMocks = vi.hoisted(() => ({
  verifyHubSignature: vi.fn(),
  loadPinnedEndpoint: vi.fn(),
  refreshEndpointFromHub: vi.fn(),
  currentPodSession: vi.fn(),
  openPodSession: vi.fn(),
  revokeAtPod: vi.fn(),
}));

vi.mock("@/lib/services/owner-pod-crypto", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/services/owner-pod-crypto")>(),
  verifyHubSignature: ownerPodMocks.verifyHubSignature,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: capacitorMocks.isNativePlatform,
    getPlatform: capacitorMocks.getPlatform,
  },
  CapacitorHttp: { request: capacitorMocks.request },
  registerPlugin: vi.fn(() => ({})),
}));

vi.mock("@/lib/capacitor", () => ({
  HushhVault: {},
  HushhAuth: { getIdToken: capacitorMocks.getIdToken },
  HushhConsent: {},
  HushhNotifications: {},
}));

vi.mock("@/lib/capacitor/kai", () => ({
  Kai: {
    addListener: vi.fn(),
    streamPortfolioImport: vi.fn(),
    streamPortfolioImportRun: vi.fn(),
    streamPortfolioAnalyzeLosers: vi.fn(),
    streamKaiAnalysis: vi.fn(),
    cancelKaiAnalysisStream: vi.fn(),
  },
  PORTFOLIO_STREAM_EVENT: "portfolio_stream",
  KAI_STREAM_EVENT: "kai_stream",
}));

vi.mock("@/lib/services/auth-service", () => ({
  AuthService: {
    getIdToken: vi.fn(async () => `header.${btoa(JSON.stringify({ sub: "uid-owner" }))}.signature`),
    getCurrentUser: vi.fn(() => capacitorMocks.isNativePlatform() ? null : { uid: "uid-owner" }),
  },
}));

vi.mock("@/lib/observability/client", () => ({
  toDurationBucket: () => "fast",
  trackApiRequestCompleted: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock("@/lib/observability/route-map", () => ({
  resolveRouteId: () => "test-route",
}));

vi.mock("@/lib/motion/api-progress-tracker", () => ({
  trackRequestStart: vi.fn(),
  trackRequestEnd: vi.fn(),
}));

vi.mock("@/lib/services/owner-pod-endpoint", () => ({
  OwnerPodError: Error,
  loadPinnedEndpoint: ownerPodMocks.loadPinnedEndpoint,
  refreshEndpointFromHub: ownerPodMocks.refreshEndpointFromHub,
  currentPodSession: ownerPodMocks.currentPodSession,
  openPodSession: ownerPodMocks.openPodSession,
  currentPodConnection: async () => ({
    endpoint: await ownerPodMocks.loadPinnedEndpoint(),
    session: await ownerPodMocks.currentPodSession(),
  }),
  revokeAtPod: ownerPodMocks.revokeAtPod,
}));

import { ApiService } from "@/lib/services/api-service";
import { Kai } from "@/lib/capacitor/kai";
import { consumeCanonicalKaiStream } from "@/lib/streaming/finance-stream-client";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const mockFetch = global.fetch as ReturnType<typeof vi.fn>;
const POD_URL = "https://one-pod-owner-abc.a.run.app";
const PIN = {
  hushhId: "ha1_owner",
  url: POD_URL,
  podKeyId: "podk_1",
  environment: "dev",
  endpointVersion: 1,
  signature: "ed25519.k.s",
  pinnedAt: 1,
};
const SESSION = {
  session: "pst1.claims.mac",
  sid: "pss_1",
  role: "app" as const,
  scopes: ["pkm.read"],
  epoch: 3,
  expiresAt: Date.now() + 10 * 3600 * 1000,
  version: 1,
  subjectId: "tdv_app_1",
};

const PUPPY_INPUT = {
  hushhId: "ha1_owner", vaultOwnerToken: "synthetic-owner", message: "hi",
  conversationId: "puppy-chat-1", puppyDeviceId: "tdv_mac_1",
  history: [] as Array<{ role: "user" | "assistant"; content: string }>,
};

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}

describe("ApiService owner-direct pod path", () => {
  it("exposes a native import resume ending without a terminal event as a recoverable stream interruption", async () => {
    capacitorMocks.isNativePlatform.mockReturnValue(true);
    vi.mocked(Kai.addListener).mockResolvedValueOnce({ remove: vi.fn() } as never);
    vi.mocked(Kai.streamPortfolioImportRun).mockResolvedValueOnce({ success: true } as never);
    try {
      const response = await ApiService.streamPortfolioImportRun({
        runId: "synthetic-run", userId: "uid-owner", vaultOwnerToken: "synthetic-owner", cursor: 4,
      });
      await expect(consumeCanonicalKaiStream(response, () => undefined)).rejects.toThrow("Stream ended without terminal event");
    } finally {
      capacitorMocks.isNativePlatform.mockReturnValue(false);
    }
  });
  it("opens a direct Private Pod chat stream for a validated native-only session", async () => {
    vi.useRealTimers();
    capacitorMocks.isNativePlatform.mockReturnValue(true);
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    ownerPodMocks.verifyHubSignature.mockResolvedValue(undefined);
    capacitorMocks.request.mockReset().mockResolvedValue({
      status: 200, data: { endpoint: PIN, dataDoorGrants: {} }, headers: {},
    });
    const remove = vi.fn();
    streamBridge.addListener.mockResolvedValue({ remove });
    streamBridge.open.mockResolvedValue({ status: 200, headers: {} });
    streamBridge.cancel.mockResolvedValue({ cancelled: true });

    const response = await ApiService.agentChatRequest("/api/one/agent-chat", {
      method: "POST",
      headers: { "X-Hushh-Consent": "HCT:synthetic" },
      body: "{}",
    }, true);

    expect(streamBridge.open).toHaveBeenLastCalledWith(expect.objectContaining({
      path: `${POD_URL}/api/one/pod/agent-chat`, method: "POST",
    }));
    const streamHeaders = new Headers(streamBridge.open.mock.calls.at(-1)![0].headers);
    expect(streamHeaders.get("Authorization")).toBe(`Bearer ${SESSION.session}`);
    expect(response.status).toBe(200);
    const removedBeforeCancel = remove.mock.calls.length;
    await response.body?.cancel();
    expect(remove).toHaveBeenCalledTimes(removedBeforeCancel + 1);
  });

  it.each([["agent_chat", false], ["agent_chat", true], ["pod", false], ["pod", true]] as const)(
    "keeps %s Stop authority through final HTTP setup (native=%s)", async (source, native) => {
      vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://dev.example");
      capacitorMocks.isNativePlatform.mockReturnValue(native);
      if (native) vi.spyOn(ApiService, "getPersonalAgentStatusForRouting").mockResolvedValue({
        hostingMode: "hussh_pods", deploymentTarget: "ace", state: "active",
      });
      vi.useRealTimers();
      ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
      ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
      for (const retired of [true, false]) {
        let current = true;
        const options = { method: "POST", beforeDispatch: async () => { queueMicrotask(() => { current = !retired; }); },
          isEffectCurrent: () => true };
        mockFetch.mockReset().mockResolvedValue(json({ stopped: true }));
        capacitorMocks.request.mockReset().mockResolvedValue({ status: 200, data: { stopped: true }, headers: {} });
        const request = source === "agent_chat"
          ? ApiService.agentChatRequest("/api/one/agent-chat/runs/old/stop", options, false, undefined, () => current)
          : ApiService.ownerPodRequest("agent-chat/runs/old/stop", options, false, undefined, undefined, () => current);
        if (retired) {
          await expect(request).rejects.toMatchObject({ name: "AbortError" });
          expect(mockFetch).not.toHaveBeenCalled();
          expect(capacitorMocks.request).not.toHaveBeenCalled();
        } else {
          await expect(request).resolves.toHaveProperty("ok", true);
          expect(native ? capacitorMocks.request : mockFetch).toHaveBeenCalledOnce();
        }
      }
    },
  );

  beforeEach(() => {
    capacitorMocks.getIdToken.mockResolvedValue({
      idToken: `header.${btoa(JSON.stringify({ sub: "uid-owner" }))}.signature`,
    });
    vi.spyOn(ApiService, "getPersonalAgentStatus").mockResolvedValue({
      hostingMode: "hussh_pods", deploymentTarget: "ace", state: "active", hushhId: "ha1_owner",
    });
    mockFetch.mockReset();
    ownerPodMocks.loadPinnedEndpoint.mockReset();
    ownerPodMocks.currentPodSession.mockReset();
    ownerPodMocks.openPodSession.mockReset();
    ownerPodMocks.refreshEndpointFromHub.mockReset();
    ownerPodMocks.refreshEndpointFromHub.mockRejectedValue(
      Object.assign(new Error("POD_DIRECT_NOT_READY"), { code: "ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY" }),
    );
    ownerPodMocks.revokeAtPod.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    capacitorMocks.isNativePlatform.mockReturnValue(false);
    ApiService.clearRoutingHostingBurstCache();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not dispatch pod adoption after its initiating owner changed during token lookup", async () => {
    let current = true;
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((done) => { resolve = done; });
    vi.spyOn(ApiService, "getFirebaseToken").mockReturnValue(promise);
    const request = ApiService.adoptOrphanPod({ isEffectCurrent: () => current });
    current = false;
    resolve("synthetic-token");
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses a vault lock during dynamic transport import before any admission or dispatch", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue({ ...SESSION, scopes: ["browser.observe"] });
    mockFetch.mockResolvedValue(json({}));
    const pending = ApiService.ownerPodRequest("browser/capability", { method: "GET" });
    advanceVaultSessionEpoch();
    await expect(pending).rejects.toThrow();
    expect(ownerPodMocks.loadPinnedEndpoint).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    await ApiService.ownerPodRequest("browser/capability", { method: "GET" });
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it.each([false, true])("routes chat/history through pod admission without hub fallback (stream=%s)", async (streaming) => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    const stream = vi.spyOn(ApiService, "apiFetchStream").mockResolvedValue(new Response("stream"));
    mockFetch.mockResolvedValue(json({ conversations: [] }));
    if (streaming) mockFetch.mockResolvedValue(json({}, 503));
    const path = streaming ? "/api/one/agent-chat" : "/api/one/agent-chat/conversations/uid-owner";
    await ApiService.agentChatRequest(path, {
      body: streaming ? JSON.stringify({ messages: [], forwardedProps: {} }) : undefined,
      method: streaming ? "POST" : "GET", headers: { Authorization: "Bearer hub-owner", "X-Hussh-Chat-Key": "synthetic-derived" },
    }, streaming);
    const calls = streaming ? stream.mock.calls : mockFetch.mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(`${POD_URL}${path.replace("/api/one/", "/api/one/pod/")}`);
    const headers = new Headers(calls[0][1]?.headers);
    expect(calls[0][1]?.credentials).toBe("omit");
    expect(headers.get("Authorization")).toBe("Bearer pst1.claims.mac");
    expect(headers.get("X-Hussh-Chat-Key")).toBe("synthetic-derived");
    expect(ApiService.getPersonalAgentStatus).not.toHaveBeenCalled();
    ownerPodMocks.currentPodSession.mockRejectedValueOnce(new Error("Pod offline"));
    await expect(ApiService.agentChatRequest(path, {}, streaming)).rejects.toThrow("Pod offline");
    expect(calls).toHaveLength(1);
  });

  it("sends only a bodyless grant request to the hub and refuses a changed signed endpoint", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    ownerPodMocks.verifyHubSignature.mockResolvedValue(undefined);
    const stream = vi.spyOn(ApiService, "apiFetchStream").mockResolvedValue(new Response("stream"));
    mockFetch.mockResolvedValue(json({ endpoint: PIN, dataDoorGrants: { email: "scoped-synthetic" } }));
    const init = { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "private synthetic" }], forwardedProps: { runtimeCredential: "synthetic-private-key" } }) };
    await ApiService.agentChatRequest("/api/one/agent-chat", init, true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toContain("/api/one/u/ha1_owner/chat-grants");
    expect(mockFetch.mock.calls[0][1].body).toBeUndefined();
    expect(JSON.parse(String(stream.mock.calls[0][1]?.body))).toMatchObject({ forwardedProps: { dataDoorGrants: { email: "scoped-synthetic" }, runtimeCredential: "synthetic-private-key" } });
    expect(ownerPodMocks.verifyHubSignature).toHaveBeenCalled();
    mockFetch.mockResolvedValue(json({ endpoint: { ...PIN, podKeyId: "replacement" }, dataDoorGrants: {} }));
    await expect(ApiService.agentChatRequest("/api/one/agent-chat", init, true)).rejects.toThrow("POD_ASSIGNMENT_CHANGED");
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it("mints scoped live-grants from the hub and attaches X-Consent-Token and data_door_grants to live/session", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    ownerPodMocks.verifyHubSignature.mockResolvedValue(undefined);
    mockFetch
      .mockResolvedValueOnce(
        json({
          endpoint: PIN,
          consentToken: "HCT:synthetic-pkm-read",
          dataDoorGrants: { invoke: "synthetic-invoke-grant" },
        }),
      )
      .mockResolvedValueOnce(
        json({
          ticket: "ticket-1",
          session_id: "voice_1",
          expires_at: 9999999999,
          model: "gemini-3.8-live",
        }),
      );

    const response = await ApiService.ownerPodRequest("live/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][0]).toContain("/api/one/u/ha1_owner/live-grants");
    expect(mockFetch.mock.calls[0][1].body).toBeUndefined();

    const [podUrl, podInit] = mockFetch.mock.calls[1] as [string, RequestInit];
    expect(podUrl).toBe(`${POD_URL}/api/one/pod/live/session`);
    const podHeaders = new Headers(podInit.headers);
    expect(podHeaders.get("Authorization")).toBe("Bearer pst1.claims.mac");
    expect(podHeaders.get("X-Consent-Token")).toBe("HCT:synthetic-pkm-read");
    expect(JSON.parse(String(podInit.body))).toEqual({
      data_door_grants: { invoke: "synthetic-invoke-grant" },
    });

    mockFetch.mockResolvedValueOnce(
      json({ endpoint: PIN, consentToken: "", dataDoorGrants: {} }),
    );
    await expect(
      ApiService.ownerPodRequest("live/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    ).rejects.toThrow("POD_LIVE_GRANTS_INVALID");
  });

  it.each(["success", "second 401", "invalid grant", "vault changed"])(
    "refreshes live consent and grants once after a 401 (%s)",
    async (outcome) => {
      ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
      ownerPodMocks.refreshEndpointFromHub.mockResolvedValue(PIN);
      ownerPodMocks.currentPodSession
        .mockResolvedValueOnce(SESSION)
        .mockResolvedValueOnce({ ...SESSION, session: "pst1.fresh.mac" });
      ownerPodMocks.verifyHubSignature.mockResolvedValue(undefined);
      mockFetch
        .mockResolvedValueOnce(json({
          endpoint: PIN,
          consentToken: "HCT:old",
          dataDoorGrants: { invoke: "old", removed: "expired" },
        }))
        .mockResolvedValueOnce(json({}, 401))
        .mockImplementationOnce(async () => {
          if (outcome === "vault changed") advanceVaultSessionEpoch();
          return json({
            endpoint: PIN,
            consentToken: outcome === "invalid grant" ? "" : "HCT:fresh",
            dataDoorGrants: { invoke: "fresh" },
          });
        })
        .mockResolvedValueOnce(json({}, outcome === "second 401" ? 401 : 200));

      const result = ApiService.ownerPodRequest("live/session", {
        method: "POST",
        body: JSON.stringify({ locale: "en", data_door_grants: { caller: "provided" } }),
      });
      if (outcome === "invalid grant" || outcome === "vault changed") {
        await expect(result).rejects.toThrow(
          outcome === "invalid grant" ? "POD_LIVE_GRANTS_INVALID" : "POD_OWNER_CHANGED",
        );
        expect(mockFetch).toHaveBeenCalledTimes(3);
        return;
      }
      expect((await result).status).toBe(outcome === "second 401" ? 401 : 200);
      expect(ownerPodMocks.openPodSession).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledTimes(4);
      expect(mockFetch.mock.calls[2][0]).toContain("/api/one/u/ha1_owner/live-grants");
      expect(mockFetch.mock.calls[2][1].body).toBeUndefined();
      expect(new Headers(mockFetch.mock.calls[1][1].headers).get("X-Consent-Token")).toBe("HCT:old");
      const [url, retry] = mockFetch.mock.calls[3] as [string, RequestInit];
      expect(url).toBe(`${POD_URL}/api/one/pod/live/session`);
      const headers = new Headers(retry.headers);
      expect(headers.get("Authorization")).toBe("Bearer pst1.fresh.mac");
      expect(headers.get("X-Consent-Token")).toBe("HCT:fresh");
      expect(JSON.parse(String(retry.body))).toEqual({
        locale: "en",
        data_door_grants: { invoke: "fresh", caller: "provided" },
      });
    },
  );

  it("refuses unpinned or non-private placement without ever falling back to the hub", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(null);
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValueOnce({ hostingMode: "unknown" });
    await expect(ApiService.agentChatRequest("/api/one/agent-chat", {})).rejects.toThrow("AGENT_PRIVATE_RUNTIME_REQUIRED");
    expect(mockFetch).not.toHaveBeenCalled();
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValueOnce({ hostingMode: "unplaced" });
    await expect(ApiService.agentChatRequest("/api/one/agent-chat", {})).rejects.toThrow("AGENT_PRIVATE_RUNTIME_REQUIRED");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("dials the pinned pod with the pod session and never touches the hub", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);
    mockFetch.mockResolvedValue(createSseResponse(['event: done\ndata: {"model":"local","modelReported":true,"provider":"puppy","grounded":false,"runtimeMode":"puppy_relay"}\n\n']));

    await ApiService.streamPuppyPodTurn({ ...PUPPY_INPUT, onToken: vi.fn() });

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${POD_URL}/api/one/pod/turn/stream`);
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer pst1.claims.mac");
    expect(headers.get("X-Consent-Token")).toBeNull();
    expect(JSON.parse(String(init.body)).runtimeCredential).toBeUndefined();
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes("/api/one/u/"))).toBe(false);
  });

  it("has no hub turn or close door left to fall back to", () => {
    expect("runPodTurn" in ApiService).toBe(false);
    expect("closePodConversation" in ApiService).toBe(false);
  });

  it.each([
    ["ready", false, "ready", true],
    ["busy", false, "busy", false],
    ["ready", true, "busy", false],
    ["offline", false, "offline", false],
    [undefined, false, "offline", false],
  ])("uses the pod's reported relay state (%s, busy=%s)", async (state, busy, expected, ready) => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    mockFetch.mockResolvedValue(json({
      subjects: [{ subjectId: "tdv_mac_1", state: "trusted", scopes: ["puppy.inference"] }],
      puppy: { links: [{ deviceId: "tdv_mac_1", state, busy }] },
    }));
    await expect(ApiService.getPuppyRelayStatus("tdv_mac_1")).resolves.toMatchObject({
      state: expected, inference_ready: ready,
    });
  });

  const sandbox = {
    hostingMode: "hussh_pods", deploymentTarget: "ace", state: "active",
    hushhId: PIN.hushhId, puppySandboxRelayEnabled: true,
  } as const;
  const edge = { ...PIN, url: "https://edge.example/u/ha1_owner" };

  it("keeps the sandbox owner path on a direct Puppy stream", async () => {
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue(sandbox);
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValueOnce(null).mockResolvedValue(edge);
    ownerPodMocks.refreshEndpointFromHub.mockResolvedValue(edge);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);
    mockFetch.mockResolvedValue(createSseResponse(['event: done\ndata: {"model":"local","modelReported":true,"provider":"puppy","grounded":false,"runtimeMode":"puppy_relay"}\n\n']));
    await ApiService.streamPuppyPodTurn({ ...PUPPY_INPUT, onToken: vi.fn() });
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(String(mockFetch.mock.calls[0][0])).toBe(`${edge.url}/api/one/pod/turn/stream`);
  });

  it("requires the sandbox capability before granting access", async () => {
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({ ...sandbox, puppySandboxRelayEnabled: false });
    await expect(ApiService.setPuppyAccess("tdv_mac_1", true, "owner", () => true, "uid-owner"))
      .rejects.toThrow("PUPPY_REQUIRES_BYOC_POD");
    expect(ownerPodMocks.refreshEndpointFromHub).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([0, 2])("handles sandbox withdrawal with binding version %s", async (bindingVersion) => {
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({ ...sandbox, puppySandboxRelayEnabled: false });
    vi.spyOn(ApiService, "apiFetch").mockResolvedValue(json({ bindingVersion }));
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValueOnce(null).mockResolvedValue(edge);
    ownerPodMocks.refreshEndpointFromHub.mockResolvedValue(edge);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    ownerPodMocks.revokeAtPod.mockResolvedValue({ delivered: false });
    await expect(ApiService.setPuppyAccess("tdv_mac_1", false, "owner", () => true, "uid-owner"))
      .resolves.toEqual({ enabled: false, revocationPending: bindingVersion > 0 });
    expect(ownerPodMocks.refreshEndpointFromHub).toHaveBeenCalledTimes(bindingVersion ? 1 : 0);
    expect(ownerPodMocks.revokeAtPod).toHaveBeenCalledTimes(bindingVersion ? 1 : 0);
  });

  it("requires a successful model probe and sends no owner content", async () => {
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue(sandbox);
    vi.spyOn(ApiService, "getPuppyDirectModels").mockResolvedValue({
      status: "available", defaultModel: "local-one", models: [{ id: "local-one" }],
      observedAt: 1, receivedAt: 2, catalogVersion: "a".repeat(64),
    });
    const probe = vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValue(json({ state: "busy" }));
    await expect(ApiService.testPuppyRelay("tdv_mac_1", "owner", new AbortController().signal, () => true)).resolves.toBe("busy");
    expect(probe.mock.calls[0][0]).toBe("puppy/probe?deviceId=tdv_mac_1");
    expect(probe.mock.calls[0][1]?.body).toBeUndefined();
    expect(probe.mock.calls[0][4]).toBe(PIN.hushhId);
  });

  it("lists models in a read-only review without asking the device to wake", async () => {
    const offline = { status: "offline", defaultModel: "", models: [], observedAt: null, receivedAt: null, catalogVersion: "" };
    vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async () => json(offline));
    const wake = vi.spyOn(ApiService, "activatePuppyWhenIdle").mockRejectedValue(new Error("PUPPY_OFFLINE"));
    window.__HUSHH_NATIVE_TEST__ = { enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "read_only" };
    try {
      await expect(ApiService.getPuppyDirectModels(PIN.hushhId, "tdv_mac_1", "owner")).resolves.toMatchObject({ status: "offline" });
      expect(wake).not.toHaveBeenCalled();
    } finally {
      window.__HUSHH_NATIVE_TEST__ = undefined;
    }
    await expect(ApiService.getPuppyDirectModels(PIN.hushhId, "tdv_mac_1", "owner")).rejects.toThrow("PUPPY_OFFLINE");
    expect(wake).toHaveBeenCalledOnce();
  });

  it("discovers a verified BYOC endpoint before the first direct turn", async () => {
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({
      hostingMode: "byoc", state: "active", hushhId: "ha1_owner",
    });
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValueOnce(null).mockResolvedValue(PIN);
    ownerPodMocks.refreshEndpointFromHub.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);
    mockFetch.mockResolvedValue(createSseResponse(['event: done\ndata: {"model":"local","modelReported":true,"provider":"puppy","grounded":false,"runtimeMode":"puppy_relay"}\n\n']));

    await ApiService.streamPuppyPodTurn({ ...PUPPY_INPUT, onToken: vi.fn() });

    expect(ownerPodMocks.refreshEndpointFromHub).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0][0])).toBe(`${POD_URL}/api/one/pod/turn/stream`);
  });

  it("refuses a pin that names another owner's pod", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue({ ...PIN, hushhId: "ha1_other" });
    vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);

    await expect(ApiService.streamPuppyPodTurn({ ...PUPPY_INPUT, onToken: vi.fn() })).rejects.toThrow(
      "POD_DIRECT_UNAVAILABLE:OWNER_MISMATCH",
    );

    expect(mockFetch).not.toHaveBeenCalled();
    expect(ownerPodMocks.currentPodSession).not.toHaveBeenCalled();
  });

  it("refuses Puppy when no matching BYOC pod is pinned and never falls back to the hub", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(null);
    vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);

    await expect(ApiService.streamPuppyPodTurn({ ...PUPPY_INPUT, onToken: vi.fn() }))
      .rejects.toThrow("PUPPY_DIRECT_BYOC_REQUIRED");
    expect(mockFetch).not.toHaveBeenCalled();
    expect(ownerPodMocks.currentPodSession).not.toHaveBeenCalled();
  });

  it("names a direct refusal instead of falling back to the hub", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);
    const turn = () => ApiService.streamPuppyPodTurn({ ...PUPPY_INPUT, onToken: vi.fn() });

    mockFetch.mockResolvedValueOnce(json({ detail: { code: "PUPPY_OFFLINE", reason: "device not linked" } }, 409));
    await expect(turn()).rejects.toThrow("PUPPY_OFFLINE");

    mockFetch.mockResolvedValueOnce(json({ detail: { code: "revoked", message: "no" } }, 403));
    await expect(turn()).rejects.toThrow("AGENT_NOT_YOURS:revoked");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls.every(([u]) => String(u).startsWith(POD_URL))).toBe(true);
  });

  it("does not start a wake when the owner changes while reading the pin", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockImplementationOnce(async () => {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "uid-other", ownerId: "uid-other", accountGeneration: 1 });
      return PIN;
    });
    const activate = vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);
    await expect(ApiService.streamPuppyPodTurn({ ...PUPPY_INPUT, onToken: vi.fn() }))
      .rejects.toThrow("POD_OWNER_CHANGED");
    expect(activate).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("releases the pending wake and names a session that could not be opened", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockRejectedValue(new Error("POD_ADMISSION_REFUSED:stale_version"));
    const wake = vi.spyOn(ApiService, "activatePuppyWhenIdle").mockImplementation(
      (_device, _token, signal) => new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    );

    await expect(ApiService.streamPuppyPodTurn({ ...PUPPY_INPUT, onToken: vi.fn() })).rejects.toThrow(
      "POD_DIRECT_UNAVAILABLE:POD_ADMISSION_REFUSED:stale_version",
    );
    expect(wake.mock.calls[0][2]?.aborted).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("streams fragmented Puppy tokens through the admitted pod and keeps terminal errors terminal", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);
    mockFetch.mockResolvedValueOnce(createSseResponse([
      'event: token\ndata: {"text":"Hello',
      ' "}\n\nevent: token\ndata: {"text":"world"}\n\n',
      'event: done\ndata: {"model":"local-m","modelReported":true,"provider":"puppy","grounded":false,"runtimeMode":"puppy_relay"}\n\n',
    ]));
    const tokens: string[] = [];
    const input = {
      ...PUPPY_INPUT, onToken: (text: string) => tokens.push(text),
    };
    const done = await ApiService.streamPuppyPodTurn(input);
    expect(tokens).toEqual(["Hello ", "world"]);
    expect(done.model).toBe("local-m");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe(`${POD_URL}/api/one/pod/turn/stream`);
    expect(JSON.parse(String(mockFetch.mock.calls[0][1]?.body))).toMatchObject({
      runtimeProvider: "puppy", puppyDeviceId: "tdv_mac_1", conversationId: "puppy-chat-1",
    });
    mockFetch.mockResolvedValueOnce(createSseResponse(['event: error\ndata: {"code":"PUPPY_OFFLINE"}\n\n']));
    await expect(ApiService.streamPuppyPodTurn(input)).rejects.toThrow("PUPPY_OFFLINE");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([true, false, "offline", "deadline"])("bounds authoritative cancellation after abort or inference deadline (stopped=%s)", async (stopped) => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    ownerPodMocks.currentPodSession.mockResolvedValue(SESSION);
    vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);
    const caller = new AbortController();
    let transportSignal: AbortSignal | undefined;
    mockFetch.mockImplementation((_url: string, init: RequestInit) => {
      if (_url.endsWith("/turn/cancel")) return stopped === "offline"
        ? new Promise<Response>(() => {}) // a stuck admission/transport cannot strand the UI
        : Promise.resolve(json({ state: stopped === true || stopped === "deadline" ? "stopped" : "unconfirmed" }));
      transportSignal = init.signal ?? undefined;
      return Promise.resolve(createSseResponse([], transportSignal));
    });
    const turn = ApiService.streamPuppyPodTurn({
      ...PUPPY_INPUT, onToken: vi.fn(), signal: caller.signal,
    });
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(transportSignal?.aborted).toBe(false);
    if (stopped !== "deadline") caller.abort(new DOMException("owner cancelled", "AbortError"));
    const outcome = stopped === "deadline" ? expect(turn).rejects.toMatchObject({ name: "TimeoutError" })
      : stopped === true ? expect(turn).rejects.toMatchObject({ name: "AbortError" })
      : expect(turn).rejects.toThrow("PUPPY_CANCEL_UNCONFIRMED");
    if (stopped === "deadline") await vi.advanceTimersByTimeAsync(170_000);
    if (stopped === "offline") await vi.advanceTimersByTimeAsync(12_000);
    await outcome;
    expect(transportSignal?.aborted).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const started = mockFetch.mock.calls[0][1] as RequestInit;
    const cancellation = mockFetch.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(cancellation.body))).toEqual({
      requestId: new Headers(started.headers).get("x-request-id"), puppyDeviceId: "tdv_mac_1",
    });
    expect(new Headers(cancellation.headers).get("Authorization")).toBe(`Bearer ${SESSION.session}`);
  });

  it.each([false, true])("preserves inference time after cold admission without late dispatch (cancel=%s)", async (cancel) => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    let admit!: (session: typeof SESSION) => void;
    ownerPodMocks.currentPodSession.mockReturnValue(new Promise((resolve) => { admit = resolve; }));
    const activate = vi.spyOn(ApiService, "activatePuppyWhenIdle").mockResolvedValue(undefined);
    mockFetch.mockImplementation((_url: string, init: RequestInit) => {
      if (_url.endsWith("/turn/cancel")) return Promise.resolve(json({ state: "stopped" }));
      return Promise.resolve(createSseResponse(
        ['event: done\ndata: {"model":"local","modelReported":true}\n\n'], init.signal, 40_000,
      ));
    });
    const caller = new AbortController();
    const onDispatch = vi.fn();
    const turn = ApiService.streamPuppyPodTurn({
      ...PUPPY_INPUT, onToken: vi.fn(), signal: caller.signal, onDispatch,
    });
    const outcome = cancel ? expect(turn).rejects.toMatchObject({ name: "AbortError" })
      : expect(turn).resolves.toMatchObject({ model: "local" });
    await vi.waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(172_000);
    expect(mockFetch).not.toHaveBeenCalled();
    if (cancel) {
      caller.abort(new DOMException("owner cancelled", "AbortError"));
      await outcome;
    }
    admit(SESSION);
    await vi.advanceTimersByTimeAsync(40_000);
    if (!cancel) await outcome;
    expect(mockFetch).toHaveBeenCalledTimes(cancel ? 0 : 1);
    expect(onDispatch).toHaveBeenCalledTimes(cancel ? 0 : 1);
  });

});

describe("ApiService.revokeTrustedDeviceEverywhere", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    ownerPodMocks.loadPinnedEndpoint.mockReset();
    ownerPodMocks.revokeAtPod.mockReset();
  });

  it("fences hub issuance first and revokes the issued-version ceiling at the pod", async () => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    const pending = { intentId: "pti_1", subjectId: "tdv_mac_1", atVersion: 1, queuedAt: 1, couriered: true };
    ownerPodMocks.revokeAtPod.mockResolvedValue({ delivered: false, pending });
    mockFetch.mockResolvedValue(
      json({ success: true, device_id: "tdv_mac_1", podBindingVersion: 7 })
    );

    const result = await ApiService.revokeTrustedDeviceEverywhere("tdv_mac_1");

    expect(ownerPodMocks.revokeAtPod).toHaveBeenCalledWith(
      "uid-owner",
      "tdv_mac_1",
      expect.anything(),
      { atVersion: 7 }
    );
    expect(mockFetch.mock.invocationCallOrder[0]).toBeLessThan(
      ownerPodMocks.revokeAtPod.mock.invocationCallOrder[0]
    );
    expect(result.pod).toEqual({ delivered: false, pending });
    expect(result.hub.ok).toBe(true);
    expect(String(mockFetch.mock.calls[0][0])).toContain(
      "/api/account/trusted-devices/tdv_mac_1"
    );
  });

  it.each(["refused", "unpinned"])("keeps revocation authority at the hub (%s)", async (boundary) => {
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(boundary === "refused" ? PIN : null);
    mockFetch.mockResolvedValue(boundary === "refused" ? json({ detail: "refused" }, 403) : json({ success: true }));
    const result = await ApiService.revokeTrustedDeviceEverywhere("tdv_mac_1");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.hub.ok).toBe(boundary !== "refused");
    expect(ownerPodMocks.revokeAtPod).not.toHaveBeenCalled();
    if (boundary === "unpinned") expect(result.pod).toEqual({ delivered: false, pending: null, unpinned: true });
  });
  it("keeps a committed hub revocation pending when the owner retires before pod delivery", async () => {
    let current = true;
    ownerPodMocks.loadPinnedEndpoint.mockResolvedValue(PIN);
    mockFetch.mockImplementation(async () => {
      current = false;
      return json({ success: true, device_id: "tdv_mac_1", podBindingVersion: 7 });
    });
    const result = await ApiService.revokeTrustedDeviceEverywhere("tdv_mac_1", "uid-owner", () => current);
    expect(result.hub.ok).toBe(true);
    expect(result.pod).toEqual({ delivered: false, pending: null });
    expect(ownerPodMocks.revokeAtPod).not.toHaveBeenCalled();
  });

});

beforeEach(() => publishValidatedAuthSessionPrincipal({ firebaseUid: "uid-owner", ownerId: "uid-owner", accountGeneration: 0 }));
