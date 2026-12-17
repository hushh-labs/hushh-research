import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ONE_VOICE_READINESS_TTL_MS,
  OneVoiceReadinessProvider,
  confirmOneVoiceReadiness,
  resetOneVoiceReadinessForTests,
  useOneVoiceReadiness,
} from "@/lib/one-voice/readiness";
import { dispatchFeedStateChanged } from "@/lib/feed/feed-events";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

const { state, hosting, readiness, ownerPodRequest, loadPinnedEndpoint, probeLocalFloci } =
  vi.hoisted(() => ({
    state: { uid: "owner-a" },
    hosting: vi.fn(),
    readiness: vi.fn(),
    ownerPodRequest: vi.fn(),
    loadPinnedEndpoint: vi.fn(),
    probeLocalFloci: vi.fn(),
  }));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { uid: state.uid }, userId: state.uid }),
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getPersonalAgentStatus: hosting,
    getOneVoiceReadiness: readiness,
    ownerPodRequest,
    rewriteLocalDevSandboxUrl: (url: string) => url,
  },
}));
vi.mock("@/lib/services/owner-pod-endpoint", () => ({
  loadPinnedEndpoint,
}));
vi.mock("@/lib/one-voice/local-floci-pod", () => ({
  probeLocalFlociPodReadiness: probeLocalFloci,
}));

function Probe() {
  const result = useOneVoiceReadiness();
  return (
    <output data-testid="readiness-probe">
      {result.microphoneOwner ?? "checking"}
    </output>
  );
}
const view = () => (
  <OneVoiceReadinessProvider>
    <Probe />
  </OneVoiceReadinessProvider>
);

const sharedReady = {
  enabled: true,
  status: "ready",
  model: "gemini-3.8-live",
  location: "us-central1",
  wsPath: "/api/one/voice/live",
};

function podReadinessResponse(body: Record<string, unknown>, ok = true) {
  return {
    ok,
    status: ok ? 200 : 503,
    json: async () => body,
  };
}

describe("voice compute follows verified owner hosting with ADK-native pod live", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  beforeEach(() => {
    vi.resetAllMocks();
    resetOneVoiceReadinessForTests();
    window.sessionStorage.clear();
    state.uid = "owner-a";
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner(state.uid);
    readiness.mockResolvedValue(sharedReady);
    probeLocalFloci.mockResolvedValue(null);
    loadPinnedEndpoint.mockResolvedValue({
      hushhId: "ha1_owner_a",
      url: "https://sandbox.hussh.si/u/ha1_owner_a",
    });
    ownerPodRequest.mockResolvedValue(
      podReadinessResponse({
        enabled: true,
        status: "ready",
        model: "gemini-3.8-live",
        location: "us-central1",
        platform: "ace",
        transport: "adk_live",
        ws_path: "/api/one/pod/live/ws",
      }),
    );
  });

  it.each([
    ["byoc", "user_gcp", "pod_live"],
    ["hussh_pods", "ace", "pod_live"],
    ["hussh_pods", "gcp", "pod_live"],
    ["unplaced", undefined, "none"],
    ["pending", "user_gcp", "none"],
    ["unknown", "user_gcp", "none"],
    [undefined, undefined, "none"],
  ])(
    "selects %s (%s) -> %s without falling back to Hub voice or legacy pod_commands",
    async (hostingMode, deploymentTarget, expected) => {
      hosting.mockResolvedValue({ hostingMode, deploymentTarget });
      render(view());
      await screen.findByText(expected);
      expect(readiness).not.toHaveBeenCalled();
    },
  );

  it("reuses one answer across focus and pushes, and asks again only once it has expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    hosting
      .mockResolvedValueOnce({ hostingMode: "unplaced" })
      .mockResolvedValue({ hostingMode: "byoc", deploymentTarget: "user_gcp" });
    render(view());
    await screen.findByText("none");
    expect(hosting).toHaveBeenCalledTimes(1);
    act(() => {
      for (let tap = 0; tap < 20; tap += 1) {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
        dispatchFeedStateChanged("arrived");
        dispatchFeedStateChanged("read");
      }
    });
    await act(async () => {});
    expect(hosting).toHaveBeenCalledTimes(1);
    expect(ownerPodRequest).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + ONE_VOICE_READINESS_TTL_MS + 1);
    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await screen.findByText("pod_live");
    expect(hosting).toHaveBeenCalledTimes(2);
    expect(ownerPodRequest).toHaveBeenCalledTimes(1);
    expect(readiness).not.toHaveBeenCalled();
  });

  it("shares one check across every reader of the app", async () => {
    hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "ace" });
    render(
      <OneVoiceReadinessProvider>
        <Probe />
        <Probe />
        <Probe />
      </OneVoiceReadinessProvider>,
    );
    await waitFor(() => expect(screen.getAllByText("pod_live")).toHaveLength(3));
    expect(hosting).toHaveBeenCalledTimes(1);
    expect(ownerPodRequest).toHaveBeenCalledTimes(1);
  });

  it("never opens voice on an expired ready answer: opening checks again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "ace" });
    render(view());
    await screen.findByText("pod_live");
    expect(ownerPodRequest).toHaveBeenCalledTimes(1);
    // Within the reuse window, opening voice does not ask the agent again.
    await expect(confirmOneVoiceReadiness()).resolves.toMatchObject({ liveEnabled: true });
    expect(ownerPodRequest).toHaveBeenCalledTimes(1);
    // Expired, and the agent now reports voice off: opening must see that, not the old "ready".
    vi.setSystemTime(Date.now() + ONE_VOICE_READINESS_TTL_MS + 1);
    ownerPodRequest.mockResolvedValue(
      podReadinessResponse({ enabled: false, status: "voice_disabled" }),
    );
    await expect(confirmOneVoiceReadiness()).resolves.toMatchObject({
      liveEnabled: false,
      microphoneOwner: "none",
    });
    expect(ownerPodRequest).toHaveBeenCalledTimes(2);
    await screen.findByText("none");
  });

  it("a new signed-in owner never reuses the last owner's answer", async () => {
    hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "ace" });
    const mounted = render(view());
    await screen.findByText("pod_live");
    expect(hosting).toHaveBeenCalledTimes(1);
    state.uid = "owner-b";
    publishValidatedAuthSessionOwner("owner-b");
    hosting.mockResolvedValue({ hostingMode: "unplaced" });
    mounted.rerender(view());
    expect(screen.getByText("checking")).toBeTruthy();
    await screen.findByText("none");
    expect(hosting).toHaveBeenCalledTimes(2);
    await expect(confirmOneVoiceReadiness()).resolves.toMatchObject({ liveEnabled: false });
  });

  it("refuses unavailable placement without arming either microphone", async () => {
    hosting.mockRejectedValue(new Error("synthetic registry failure"));
    render(view());
    await screen.findByText("none");
  });

  it("recovers in the same tab after hosting invalidation", async () => {
    hosting
      .mockRejectedValueOnce(new Error("synthetic outage"))
      .mockResolvedValue({ hostingMode: "byoc", deploymentTarget: "user_gcp" });
    render(view());
    await screen.findByText("none");
    act(() => dispatchFeedStateChanged());
    await screen.findByText("pod_live");
    expect(readiness).not.toHaveBeenCalled();
  });

  it("discards an old owner's response even after returning to the same UID", async () => {
    let settle!: (value: { hostingMode: string }) => void;
    hosting.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    const mounted = render(view());
    await waitFor(() => expect(hosting).toHaveBeenCalledOnce());
    publishValidatedAuthSessionOwner("owner-b");
    publishValidatedAuthSessionOwner("owner-a");
    hosting.mockResolvedValue({
      hostingMode: "byoc",
      deploymentTarget: "user_gcp",
    });
    mounted.rerender(view());
    await screen.findByText("pod_live");
    await act(async () => {
      settle({ hostingMode: "unplaced" });
    });
    expect(screen.getByText("pod_live")).toBeTruthy();
  });

  it.each(["user_azure", undefined, "unknown"])(
    "does not arm voice or fall back to Shared for BYOC target %s",
    async (deploymentTarget) => {
      hosting.mockResolvedValue({ hostingMode: "byoc", deploymentTarget });
      render(view());
      await screen.findByText("none");
      expect(readiness).not.toHaveBeenCalled();
    },
  );

  it.each(["ace", "gcp"])(
    "arms direct pod_live without Shared or pod_commands fallback for hussh_pods target %s",
    async (deploymentTarget) => {
      hosting.mockResolvedValue({
        hostingMode: "hussh_pods",
        deploymentTarget,
      });
      render(view());
      await screen.findByText("pod_live");
      expect(readiness).not.toHaveBeenCalled();
    },
  );

  it("honestly disables voice (never falls back to pod_commands) when remote pod live is unavailable", async () => {
    ownerPodRequest.mockResolvedValue(
      podReadinessResponse({ enabled: false, status: "voice_disabled" }),
    );
    hosting.mockResolvedValue({
      hostingMode: "hussh_pods",
      deploymentTarget: "ace",
    });
    render(view());
    await screen.findByText("none");
  });

  it("prefers local Floci slim pod when probeLocalFlociPodReadiness answers ready on localhost", async () => {
    probeLocalFloci.mockResolvedValue({
      podBaseUrl: "http://127.0.0.1:8090/u/ha1_owner_a",
      localFlociPod: true,
      data: {
        enabled: true,
        status: "ready",
        model: "gemini-3.8-live",
        location: "us-central1",
        platform: "ace",
        transport: "adk_live",
        ws_path: "/api/one/pod/live/ws",
      },
    });
    hosting.mockResolvedValue({
      hostingMode: "hussh_pods",
      deploymentTarget: "ace",
      hushhId: "ha1_owner_a",
    });
    render(view());
    await screen.findByText("pod_live");
    expect(ownerPodRequest).not.toHaveBeenCalled();
  });

  it.each(["azure", undefined, "unknown"])(
    "does not arm voice for unsupported hussh_pods target %s",
    async (deploymentTarget) => {
      hosting.mockResolvedValue({
        hostingMode: "hussh_pods",
        deploymentTarget,
      });
      render(view());
      await screen.findByText("none");
      expect(readiness).not.toHaveBeenCalled();
    },
  );
});
