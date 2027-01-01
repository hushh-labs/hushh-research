import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  link: { current: null as unknown },
  owner: "owner",
  firebaseUid: "owner",
  hosting: vi.fn(),
  getPuppyAccess: vi.fn(),
  setPuppyAccess: vi.fn(),
  revokeTrustedDevice: vi.fn(),
}));

vi.mock("@/lib/firebase", () => ({
  useAuth: () => ({ user: { uid: mocks.firebaseUid }, userId: mocks.owner }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultOwnerToken: "owner-capability" }),
}));
vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getCurrentUser: () => ({ uid: mocks.firebaseUid }) },
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getPersonalAgentStatus: mocks.hosting,
    getPuppyAccess: mocks.getPuppyAccess,
    setPuppyAccess: mocks.setPuppyAccess,
    revokeTrustedDevice: mocks.revokeTrustedDevice,
  },
}));
vi.mock("@/lib/services/use-puppy-link", () => ({
  usePuppyLink: () => mocks.link.current,
}));
vi.mock("@/components/agent/private-puppy-inference-panel", () => ({
  PrivatePuppyInferencePanel: ({ sharedDock = false, active = true }) => (
    <div data-testid="private-puppy-panel">
      <AgentDockPortal enabled={sharedDock} active={active} visible>
        <AgentBarSurface embedded={sharedDock}>
          <textarea aria-label="Message Puppy One" />
        </AgentBarSurface>
      </AgentDockPortal>
    </div>
  ),
}));
vi.mock("@/components/agent/puppy-menu-models", () => ({
  PuppyMenuModels: ({
    onScreen,
    hushhId,
    deviceId,
  }: {
    onScreen: boolean;
    hushhId: string;
    deviceId: string;
  }) => (
    <output data-testid="menu-models">
      {JSON.stringify({ onScreen, hushhId, deviceId })}
    </output>
  ),
}));

import { PuppyOneSurface } from "@/components/agent/puppy-one-surface";
import { createPuppyModelMenu } from "@/lib/agent/puppy-model-menu";
import { AgentDockPortal, AgentDockProvider } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import type { PuppyLink } from "@/lib/services/puppy-one-service";
import {
  publishValidatedAuthSessionOwner,
  publishValidatedAuthSessionPrincipal,
} from "@/lib/auth/session-owner";

function link(overrides: Partial<PuppyLink>): PuppyLink {
  return {
    state: "unavailable",
    device: null,
    activeCount: 0,
    checkedAt: Date.now(),
    ...overrides,
  };
}

beforeEach(() => {
  mocks.owner = "owner";
  mocks.firebaseUid = "owner";
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionPrincipal({
    firebaseUid: mocks.firebaseUid,
    ownerId: mocks.owner,
    accountGeneration: 0,
  });
  mocks.hosting.mockResolvedValue({
    hostingMode: "byoc",
    state: "active",
    hushhId: "pod-1",
  });
  mocks.getPuppyAccess.mockReset();
  mocks.getPuppyAccess.mockResolvedValue(true);
  mocks.setPuppyAccess.mockReset();
  mocks.setPuppyAccess.mockResolvedValue({ enabled: false, revocationPending: false });
  mocks.revokeTrustedDevice.mockReset();
  mocks.link.current = link({ state: "unlinked" });
});

describe("PuppyOneSurface", () => {
  it("always renders PrivatePuppyInferencePanel for supported pods without Hermes chat", async () => {
    render(
      <AgentDockProvider>
        <PuppyOneSurface active sharedDock />
      </AgentDockProvider>,
    );

    expect(await screen.findByTestId("private-puppy-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("hermes-switch-card")).not.toBeInTheDocument();
  });

  it("shows the guided Hermes switch card when a Hermes-paired Mac is active and never unlinks it", async () => {
    mocks.link.current = link({
      state: "live",
      activeCount: 1,
      device: {
        id: "dev-hermes-1",
        name: "Kushal's Mac",
        lastHeartbeatAt: Date.now() - 30_000,
        lastSyncedAt: null,
        heartbeat: {
          agent_version: "0.9.2",
          current_model: "gemma-4-26b-a4b-qat",
          busy: false,
        },
      },
    });

    render(
      <AgentDockProvider>
        <PuppyOneSurface active sharedDock />
      </AgentDockProvider>,
    );

    expect(await screen.findByTestId("private-puppy-panel")).toBeInTheDocument();
    const card = await screen.findByTestId("hermes-switch-card");
    expect(mocks.getPuppyAccess).toHaveBeenCalledWith("dev-hermes-1", "owner-capability");
    expect(card).toHaveTextContent("Kushal's Mac");
    expect(card).toHaveTextContent("WhatsApp");
    expect(card).toHaveTextContent("Source Library");

    fireEvent.click(screen.getByRole("button", { name: "Switch off Hermes model relay" }));
    await waitFor(() =>
      expect(mocks.setPuppyAccess).toHaveBeenCalledWith(
        "dev-hermes-1",
        false,
        "owner-capability",
        expect.any(Function),
        "owner",
      ),
    );
    expect(await screen.findByTestId("hermes-switch-done")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Switch off Hermes model relay" }),
    ).not.toBeInTheDocument();
    expect(mocks.revokeTrustedDevice).not.toHaveBeenCalled();
  });

  it("hides the Hermes switch card when relay access is already disabled", async () => {
    mocks.getPuppyAccess.mockResolvedValue(false);
    mocks.link.current = link({
      state: "live",
      activeCount: 1,
      device: {
        id: "dev-hermes-off",
        name: "Kushal's Mac",
        lastHeartbeatAt: Date.now() - 30_000,
        lastSyncedAt: null,
        heartbeat: {
          agent_version: "0.9.2",
          current_model: "gemma-4-26b-a4b-qat",
          busy: false,
        },
      },
    });

    render(
      <AgentDockProvider>
        <PuppyOneSurface active sharedDock />
      </AgentDockProvider>,
    );

    expect(await screen.findByTestId("private-puppy-panel")).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.getPuppyAccess).toHaveBeenCalledWith("dev-hermes-off", "owner-capability"),
    );
    expect(screen.queryByTestId("hermes-switch-card")).not.toBeInTheDocument();
  });

  it("keeps menu models synced when hidden", async () => {
    mocks.link.current = link({
      state: "live",
      activeCount: 1,
      device: {
        id: "dev-desktop-1",
        name: "Bryan's Mac",
        lastHeartbeatAt: Date.now() - 10_000,
        lastSyncedAt: null,
        heartbeat: { agent_version: "one-desktop/26.12.20", current_model: "qwen3-8b" },
      },
    });
    const menu = createPuppyModelMenu();

    render(
      <AgentDockProvider>
        <PuppyOneSurface active={false} sharedDock modelMenu={menu} />
      </AgentDockProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("menu-models")).toHaveTextContent(
        '"deviceId":"dev-desktop-1"',
      ),
    );
    expect(screen.queryByTestId("hermes-switch-card")).not.toBeInTheDocument();
  });

  it("shows hosting guidance when no private pod is ready", async () => {
    mocks.hosting.mockResolvedValue({ hostingMode: "unplaced", state: "unplaced", hushhId: null });
    render(
      <AgentDockProvider>
        <PuppyOneSurface active sharedDock />
      </AgentDockProvider>,
    );
    expect(await screen.findByText("Set up a private pod to connect Puppy.")).toBeInTheDocument();
  });
});
