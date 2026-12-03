import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OneVoiceReadinessProvider,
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
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    vi.resetAllMocks();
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
    ["byoc", "pod_live"],
    ["shared", "shared_live"],
    ["pending", "none"],
    ["unknown", "none"],
    ["hussh_pods", "none"],
    [undefined, "none"],
  ])(
    "selects %s without falling back to Shared or legacy pod_commands",
    async (hostingMode, expected) => {
      hosting.mockResolvedValue({ hostingMode, deploymentTarget: "user_gcp" });
      render(view());
      await screen.findByText(expected);
    },
  );

  it("refreshes placement even with a cached ready hub and after focus", async () => {
    window.sessionStorage.setItem(
      "one_voice_readiness_v1:owner-a",
      JSON.stringify({
        at: Date.now(),
        value: {
          status: "resolved",
          liveEnabled: true,
          serverStatus: "ready",
          model: "gemini-3.8-live",
          location: "us-central1",
          wsPath: "/api/one/voice/live",
        },
      }),
    );
    hosting
      .mockResolvedValueOnce({ hostingMode: "shared" })
      .mockResolvedValue({ hostingMode: "byoc", deploymentTarget: "user_gcp" });
    render(view());
    await screen.findByText("shared_live");
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await screen.findByText("pod_live");
    expect(hosting).toHaveBeenCalledTimes(2);
    expect(readiness).not.toHaveBeenCalled();
  });

  it("does not extend provider-cache lifetime when focus reuses it", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    hosting.mockResolvedValue({ hostingMode: "shared" });
    render(view());
    await screen.findByText("shared_live");
    now += 9 * 60_000;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(hosting).toHaveBeenCalledTimes(2));
    expect(readiness).toHaveBeenCalledOnce();
    now += 2 * 60_000;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(readiness).toHaveBeenCalledTimes(2));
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
      settle({ hostingMode: "shared" });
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
