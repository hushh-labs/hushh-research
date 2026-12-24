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

  it("refreshes placement after focus without consulting any Hub voice readiness cache", async () => {
    hosting
      .mockResolvedValueOnce({ hostingMode: "unplaced" })
      .mockResolvedValue({ hostingMode: "byoc", deploymentTarget: "user_gcp" });
    render(view());
    await screen.findByText("none");
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await screen.findByText("pod_live");
    expect(hosting).toHaveBeenCalledTimes(2);
    expect(readiness).not.toHaveBeenCalled();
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

  it("asks a ready agent once across focus, visibility and Feed events, and again when placement changes", async () => {
    hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "gcp", hushhId: "ha1_owner_a" });
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    render(view());
    await screen.findByText("pod_live");
    const wake = async () => {
      for (const event of [
        () => window.dispatchEvent(new Event("focus")),
        () => document.dispatchEvent(new Event("visibilitychange")),
        () => dispatchFeedStateChanged(),
      ]) {
        const before = hosting.mock.calls.length;
        act(() => { event(); });
        await waitFor(() => expect(hosting.mock.calls.length).toBe(before + 1));
        await act(async () => {});
      }
    };
    await wake();
    expect(ownerPodRequest).toHaveBeenCalledTimes(1);
    now.mockReturnValue(start + 5 * 60_000);
    await wake();
    expect(ownerPodRequest).toHaveBeenCalledTimes(2);
    hosting.mockResolvedValue({ hostingMode: "byoc", deploymentTarget: "user_gcp", hushhId: "ha1_owner_a" });
    await wake();
    expect(ownerPodRequest).toHaveBeenCalledTimes(3);
  });

  it("asks an agent that was not ready again after ten seconds", async () => {
    hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "gcp" });
    const ready = ownerPodRequest.getMockImplementation()!;
    ownerPodRequest.mockResolvedValue(podReadinessResponse({ enabled: false, status: "provider_unavailable" }));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    render(view());
    await screen.findByText("none");
    ownerPodRequest.mockImplementation(ready);
    now.mockReturnValue(1_000_000 + 10_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await screen.findByText("pod_live");
    expect(ownerPodRequest).toHaveBeenCalledTimes(2);
  });

  it("asks an agent that was not ready again as soon as hosting says it changed", async () => {
    hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "gcp" });
    const ready = ownerPodRequest.getMockImplementation()!;
    ownerPodRequest.mockResolvedValue(podReadinessResponse({ enabled: false, status: "provider_unavailable" }));
    render(view());
    await screen.findByText("none");
    ownerPodRequest.mockImplementation(ready);
    act(() => dispatchFeedStateChanged("action"));
    await screen.findByText("pod_live");
    expect(ownerPodRequest).toHaveBeenCalledTimes(2);
  });

  const asleep = () => ({
    ok: false,
    status: 503,
    headers: new Headers({ "x-hussh-pod-state": "waking", "retry-after": "10" }),
    json: async () => ({ code: "SANDBOX_NOT_RUNNING" }),
  });

  it("keeps voice tappable while the agent sleeps, without asking it again on every event", async () => {
    hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "gcp", hushhId: "ha1_owner_a" });
    ownerPodRequest.mockResolvedValue(asleep());
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    render(view());
    await screen.findByText("pod_live");
    expect(ownerPodRequest).toHaveBeenCalledTimes(1);
    for (const event of [
      () => window.dispatchEvent(new Event("focus")),
      () => dispatchFeedStateChanged("action"),
      () => dispatchFeedStateChanged("arrived"),
    ]) {
      const before = hosting.mock.calls.length;
      act(() => { event(); });
      await waitFor(() => expect(hosting.mock.calls.length).toBe(before + 1));
      await act(async () => {});
    }
    expect(ownerPodRequest).toHaveBeenCalledTimes(1);
    // The gateway's wait, then twice as long while it keeps sleeping.
    now.mockReturnValue(1_000_000 + 10_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(ownerPodRequest).toHaveBeenCalledTimes(2));
    now.mockReturnValue(1_000_000 + 10_000 + 15_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await act(async () => {});
    expect(ownerPodRequest).toHaveBeenCalledTimes(2);
    now.mockReturnValue(1_000_000 + 10_000 + 20_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(ownerPodRequest).toHaveBeenCalledTimes(3));
    await screen.findByText("pod_live");
  });

  it("keeps voice off while asleep when the agent said voice is off when awake", async () => {
    hosting.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "gcp", hushhId: "ha1_owner_a" });
    ownerPodRequest.mockResolvedValue(podReadinessResponse({ enabled: false, status: "disabled" }));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    render(view());
    await screen.findByText("none");
    ownerPodRequest.mockResolvedValue(asleep());
    now.mockReturnValue(1_000_000 + 10_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(ownerPodRequest).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.getByTestId("readiness-probe").textContent).toBe("none");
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
