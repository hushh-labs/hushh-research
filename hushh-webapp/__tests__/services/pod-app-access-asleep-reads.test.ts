/**
 * A background read never wakes a sleeping agent; the gateway says so with Retry-After. The app
 * must not ask again 1.2 s later (UAT, 19 Dec: one browser asked 4,032 times in 8.7 hours).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { forgetAgentAnswers, ownerPodRequest, resetCachedChatGrantsForTests } from "@/lib/services/pod-app-access";

const pod = vi.hoisted(() => ({
  loadPinnedEndpoint: vi.fn(),
  refreshEndpointFromHub: vi.fn(),
  currentPodConnection: vi.fn(),
  verifyHubSignature: vi.fn(async () => undefined),
}));
vi.mock("@/lib/services/api-service", () => ({ ApiService: {} }));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: { getCurrentUser: () => ({ uid: "owner" }) } }));
vi.mock("@/lib/services/owner-pod-endpoint", () => ({
  loadPinnedEndpoint: pod.loadPinnedEndpoint,
  refreshEndpointFromHub: pod.refreshEndpointFromHub,
  currentPodConnection: pod.currentPodConnection,
}));
vi.mock("@/lib/services/owner-pod-crypto", () => ({ verifyHubSignature: pod.verifyHubSignature }));

const URL = "https://sandbox.example/u/ha1_owner";
const PIN = { hushhId: "ha1_owner", url: URL, podKeyId: "podk_1", environment: "dev", endpointVersion: 2 };
const READINESS = `${URL}/api/one/pod/live/readiness`;
const gateway = (headers: Record<string, string>) =>
  new Response(JSON.stringify({ code: "SANDBOX_NOT_RUNNING" }), {
    status: 503,
    headers: { "content-type": "application/json", "x-hussh-pod-state": "waking", ...headers },
  });

function harness(answer: () => Response) {
  const fetch = vi.fn(async () => answer());
  const ports = { transport: async () => ({ hub: vi.fn(), direct: vi.fn() }), fetch } as unknown as
    Parameters<typeof ownerPodRequest>[2];
  const reads = () => fetch.mock.calls.filter(([url]) => url === READINESS).length;
  return { ports, reads };
}

beforeEach(() => {
  vi.clearAllMocks();
  forgetAgentAnswers();
  resetCachedChatGrantsForTests();
  publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 1 });
  pod.loadPinnedEndpoint.mockResolvedValue(PIN);
  pod.currentPodConnection.mockResolvedValue({
    endpoint: PIN,
    session: { session: "pst1.cached", subjectId: "sub_1", role: "app", scopes: ["pod.status"] },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("asks a sleeping agent once and hands back the gateway's answer", async () => {
  const { ports, reads } = harness(() => gateway({ "retry-after": "10" }));
  const response = await ownerPodRequest("live/readiness", { method: "GET" }, ports);
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("10");
  expect(reads()).toBe(1);
});

it("still asks a starting agent again shortly", async () => {
  vi.useFakeTimers();
  const { ports, reads } = harness(() => gateway({}));
  const read = ownerPodRequest("live/readiness", { method: "GET" }, ports);
  await vi.advanceTimersByTimeAsync(1_200);
  await read;
  expect(reads()).toBe(2);
});
