import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  userId: "owner-1" as string | null,
  ownerToken: "owner-capability" as string | null,
  link: { state: "unlinked", device: null } as {
    state: string;
    device: { id: string; name?: string } | null;
  } | null,
  pathname: "/one/puppy",
  searchParams: new URLSearchParams(),
  openProfilePane: vi.fn(),
  streamPuppyPodTurn: vi.fn(),
  getPuppyRelayStatus: vi.fn(),
  getPersonalAgentStatus: vi.fn(),
  pendingRevocations: vi.fn(),
  refreshPuppyLink: vi.fn(),
  startPairing: vi.fn(),
  stopPairing: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock("@/lib/services/puppy-link-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/services/puppy-link-store")>(),
  watchPuppyPairing: () => {
    mocks.startPairing();
    return mocks.stopPairing;
  },
}));

vi.mock("@/lib/observability/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/observability/client")>();
  return { ...original, trackEvent: mocks.trackEvent };
});

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useSearchParams: () => mocks.searchParams,
}));

vi.mock("@/lib/firebase", () => ({
  useAuth: () => ({
    user: mocks.userId ? { uid: mocks.userId } : null,
    userId: mocks.userId,
  }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultOwnerToken: mocks.ownerToken }),
}));

vi.mock("@/lib/hermes/use-puppy-link", () => ({
  usePuppyLink: () => mocks.link,
}));

vi.mock("@/lib/navigation/profile-pane", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/navigation/profile-pane")>();
  return {
    ...original,
    openProfilePane: mocks.openProfilePane,
  };
});

vi.mock("@/lib/services/puppy-one-service", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/services/puppy-one-service")>();
  return {
    ...original,
    refreshPuppyLink: mocks.refreshPuppyLink,
  };
});

vi.mock("@/lib/services/api-service", () => ({
  PUPPY_TURN_DEADLINE_MS: 205_000,
  PUPPY_INFERENCE_DEADLINE_MS: 170_000,
  ApiService: {
    streamPuppyPodTurn: mocks.streamPuppyPodTurn,
    getPuppyRelayStatus: mocks.getPuppyRelayStatus,
    getPersonalAgentStatus: mocks.getPersonalAgentStatus,
    getPodMemoryStatus: async () => null,
  },
}));

vi.mock("@/lib/services/owner-pod-endpoint", () => ({
  pendingRevocations: mocks.pendingRevocations,
}));

vi.mock("@/components/agent/pod-memory-consent-row", () => ({
  PodMemoryConsentRow: () => null,
}));

vi.mock("@/components/agent/puppy-remote-model-picker", () => ({
  PuppyRemoteModelPicker: () => null,
}));

import { PrivatePuppyInferencePanel } from "@/components/agent/private-puppy-inference-panel";
import { PUPPY_ONE_INSTALL_URL } from "@/lib/services/puppy-one-service";

beforeEach(() => {
  window.sessionStorage.clear();
  // Reset only transport stubs. vi.resetAllMocks() wipes Vitest's matchMedia stub.
  for (const mock of Object.values(mocks)) {
    if (vi.isMockFunction(mock)) mock.mockReset();
  }
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  mocks.userId = "owner-1";
  mocks.ownerToken = "owner-capability";
  mocks.link = { state: "unlinked", device: null };
  mocks.pathname = "/one/puppy";
  mocks.searchParams = new URLSearchParams();
  mocks.pendingRevocations.mockResolvedValue([]);
  mocks.refreshPuppyLink.mockResolvedValue({ state: "unlinked", device: null });
  mocks.getPersonalAgentStatus.mockResolvedValue({
    hostingMode: "byoc",
    state: "active",
    hushhId: "owner-pod-1",
  });
  mocks.streamPuppyPodTurn.mockImplementation(
    async ({ onToken, onDispatch }: { onToken: (text: string) => void; onDispatch: () => void }) => {
      onDispatch();
      onToken("Puppy answered");
      return {
        model: "local-model",
        modelReported: true,
        provider: "puppy",
        runtimeMode: "device-relay",
      };
    },
  );
});

const setupCompleted = () =>
  mocks.trackEvent.mock.calls.filter(([name]) => name === "puppy_setup_completed");

describe("PrivatePuppyInferencePanel setup timing", () => {
  const pairThenReply = async (rerender: (ui: React.ReactElement) => void) => {
    mocks.link = { state: "live", device: { id: "device-1", name: "MacBook Pro" } };
    mocks.refreshPuppyLink.mockResolvedValue(mocks.link);
    rerender(<PrivatePuppyInferencePanel />);
    fireEvent.change(screen.getByRole("textbox", { name: "Message Puppy One" }), {
      target: { value: "Hello Puppy" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
  };

  it("counts a reply that finishes inside one frame", async () => {
    const { rerender } = render(<PrivatePuppyInferencePanel />);
    await pairThenReply(rerender);
    expect(setupCompleted()).toHaveLength(1);
    expect(window.sessionStorage.getItem("puppy.setup.started:pod:owner-1")).toBeNull();
  });

  it("does not start the timer while the panel is hidden", () => {
    render(<PrivatePuppyInferencePanel active={false} />);
    expect(window.sessionStorage.getItem("puppy.setup.started:pod:owner-1")).toBeNull();
  });

  it("does not reuse another account's start after a switch", async () => {
    const { rerender } = render(<PrivatePuppyInferencePanel />);
    mocks.userId = "owner-2";
    await pairThenReply(rerender);
    expect(setupCompleted()).toHaveLength(0);
    expect(window.sessionStorage.getItem("puppy.setup.started:pod:owner-1")).not.toBeNull();
  });

  it("clears the timer when the first reply is stopped", async () => {
    mocks.streamPuppyPodTurn.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );
    const { rerender } = render(<PrivatePuppyInferencePanel />);
    mocks.link = { state: "live", device: { id: "device-1", name: "MacBook Pro" } };
    mocks.refreshPuppyLink.mockResolvedValue(mocks.link);
    rerender(<PrivatePuppyInferencePanel />);
    fireEvent.change(screen.getByRole("textbox", { name: "Message Puppy One" }), {
      target: { value: "Hello Puppy" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));
    fireEvent.click(await screen.findByRole("button", { name: /stop/i }));
    await waitFor(() =>
      expect(window.sessionStorage.getItem("puppy.setup.started:pod:owner-1")).toBeNull(),
    );
    expect(setupCompleted()).toHaveLength(0);
  });
});

describe("PrivatePuppyInferencePanel pairing flow", () => {
  it("renders shared PuppyPairingCard, copies command, opens Trusted devices, and locks composer when unlinked", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(<PrivatePuppyInferencePanel />);

    expect(screen.getByTestId("puppy-pairing-card")).toBeInTheDocument();
    expect(screen.queryByTestId("puppy-greeting")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Puppy One" })).toBeDisabled();
    // Deployed origins time setup too, and the start survives a reload.
    expect(window.sessionStorage.getItem("puppy.setup.started:pod:owner-1")).not.toBeNull();
    expect(screen.getByRole("link", { name: "Get Puppy One on GitHub" })).toHaveAttribute(
      "href",
      PUPPY_ONE_INSTALL_URL,
    );

    const trustedDevices = screen.getByRole("link", { name: "Trusted devices" });
    expect(trustedDevices).toHaveAttribute(
      "href",
      expect.stringContaining("profile_detail=trusted-devices"),
    );
    fireEvent.click(trustedDevices);
    expect(mocks.openProfilePane).toHaveBeenCalledWith(
      "/one/puppy",
      mocks.searchParams,
      { panel: "security", detail: "trusted-devices" },
      { returnsToOrigin: true },
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy hermes model" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("hermes model"));
    fireEvent.click(screen.getByRole("button", { name: "Copy /hussh-one connect dev" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/hussh-one connect dev"));

    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    await waitFor(() => expect(mocks.refreshPuppyLink).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText(
        "No linked computer found yet. Run /hussh-one connect dev in Hermes on your computer first, signed in with this account.",
      ),
    ).toBeInTheDocument();
  });

  it("renders revoked pairing state without install link and unlocks when link recovers", async () => {
    mocks.link = { state: "revoked", device: null };
    mocks.refreshPuppyLink.mockResolvedValueOnce({ state: "revoked", device: null });

    const { rerender } = render(<PrivatePuppyInferencePanel />);

    expect(screen.getByTestId("puppy-pairing-card")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Get Puppy One on GitHub" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Trusted devices" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Puppy One" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    expect(
      await screen.findByText(
        "That Mac was unlinked. Run /hussh-one connect dev in Hermes on that Mac to pair again.",
      ),
    ).toBeInTheDocument();

    mocks.link = { state: "live", device: { id: "device-1", name: "MacBook Pro" } };
    rerender(<PrivatePuppyInferencePanel />);

    expect(screen.queryByTestId("puppy-pairing-card")).not.toBeInTheDocument();
    expect(screen.getByTestId("puppy-greeting")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Puppy One" })).toBeEnabled();
  });

  it("keeps transcript visible and shows reconnect card if Mac is revoked mid-conversation", async () => {
    mocks.link = { state: "live", device: { id: "device-1", name: "MacBook Pro" } };
    mocks.refreshPuppyLink.mockResolvedValue({
      state: "live",
      device: { id: "device-1", name: "MacBook Pro" },
    });
    const { rerender } = render(<PrivatePuppyInferencePanel />);

    const input = screen.getByRole("textbox", { name: "Message Puppy One" });
    fireEvent.change(input, { target: { value: "Hello Puppy" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();

    mocks.link = { state: "revoked", device: null };
    rerender(<PrivatePuppyInferencePanel />);

    expect(screen.getByText("Puppy answered")).toBeInTheDocument();
    expect(screen.getByTestId("puppy-pairing-card")).toBeInTheDocument();
    expect(mocks.startPairing).toHaveBeenCalledOnce();
    rerender(<PrivatePuppyInferencePanel active={false} />);
    expect(mocks.stopPairing).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox", { name: "Message Puppy One" })).toBeDisabled();
  });

  it("ignores stale Check connection results after an account switch", async () => {
    let resolveRefresh!: (value: { state: string; device: null }) => void;
    mocks.refreshPuppyLink.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    const { rerender } = render(<PrivatePuppyInferencePanel />);
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    expect(screen.getByRole("button", { name: "Checking" })).toBeDisabled();

    mocks.userId = "owner-2";
    rerender(<PrivatePuppyInferencePanel />);
    expect(screen.getByRole("button", { name: "Check connection" })).toBeEnabled();

    await act(async () => {
      resolveRefresh({ state: "unlinked", device: null });
    });

    expect(
      screen.queryByText(
        "No linked computer found yet. Run /hussh-one connect dev in Hermes on your computer first, signed in with this account.",
      ),
    ).not.toBeInTheDocument();
  });

  it("keeps a quiet link out of pairing and hides prompts and attachments", () => {
    mocks.link = { state: "quiet", device: { id: "device-1", name: "MacBook Pro" } };
    render(<PrivatePuppyInferencePanel leadingControls={<button>Attach</button>} />);
    expect(screen.queryByTestId("puppy-pairing-card")).toBeNull();
    expect(screen.queryByTestId("puppy-greeting")).toBeNull();
    expect(screen.queryByRole("button", { name: "Attach" })).toBeNull();
    expect(screen.getByPlaceholderText("Puppy One is offline — viewing saved chats")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send to Puppy One" })).toBeDisabled();
  });

  it.each([
    ["null (initial poll)", null],
    ["live", { state: "live", device: { id: "device-1", name: "MacBook Pro" } }],
    ["unavailable", { state: "unavailable", device: null }],
  ])("leaves greeting and composer unlocked for %s state", (_label, state) => {
    mocks.link = state;
    render(<PrivatePuppyInferencePanel />);

    expect(screen.queryByTestId("puppy-pairing-card")).not.toBeInTheDocument();
    expect(screen.getByTestId("puppy-greeting")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Puppy One" })).toBeEnabled();
  });
});
