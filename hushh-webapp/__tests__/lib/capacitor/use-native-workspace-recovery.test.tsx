import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import type { NativeWorkspaceChoice, NativeWorkspaceProjection } from "@/lib/capacitor/native-workspace";

const mockState = vi.hoisted(() => ({
  nativeEnabled: true,
  documentId: "public-recovery-doc",
  privacy: { generation: 0, shielded: false, appIsActive: true, cause: "inactive" as const },
  listeners: new Map<string, Set<(event: unknown) => void>>(),
  getCapabilities: vi.fn(),
  applyWorkspace: vi.fn(),
  retireWorkspace: vi.fn(),
  confirmWorkspaceChoice: vi.fn(),
  settleWorkspaceChoice: vi.fn(),
  getWorkspaceState: vi.fn(),
}));

vi.mock("@/lib/capacitor/native-presentation-policy", () => ({
  customNativePresentationEnabled: () => mockState.nativeEnabled,
  liveInterfaceSwitchAvailable: () => false,
}));

vi.mock("@/lib/capacitor/session-privacy", () => ({
  nativeDocumentId: () => mockState.documentId,
  nativePrivacyObservation: () => ({ state: mockState.privacy }),
  subscribeNativePrivacyObservation: () => () => undefined,
  nativePrivacyCanInteract: (state = mockState.privacy) => Boolean(state?.appIsActive && !state.shielded),
}));

vi.mock("@/lib/capacitor/native-control-appearance", () => ({
  useNativeControlAppearance: () => ({
    appearance: "light" as const,
    accentHex: "#007aff",
    foregroundHex: "#111111",
  }),
  nativeColorTokenHex: () => "#ffffff",
}));

vi.mock("@/lib/capacitor/native-drawers", async () => {
  const actual = await vi.importActual<typeof import("@/lib/capacitor/native-drawers")>(
    "@/lib/capacitor/native-drawers",
  );
  const plugin = {
    getCapabilities: (...args: unknown[]) => mockState.getCapabilities(...args),
    applyWorkspace: (...args: unknown[]) => mockState.applyWorkspace(...args),
    retireWorkspace: (...args: unknown[]) => mockState.retireWorkspace(...args),
    confirmWorkspaceChoice: (...args: unknown[]) => mockState.confirmWorkspaceChoice(...args),
    settleWorkspaceChoice: (...args: unknown[]) => mockState.settleWorkspaceChoice(...args),
    getWorkspaceState: (...args: unknown[]) => mockState.getWorkspaceState(...args),
    addListener: async (name: string, callback: (event: unknown) => void) => {
      let group = mockState.listeners.get(name);
      if (!group) {
        group = new Set();
        mockState.listeners.set(name, group);
      }
      group.add(callback);
      return {
        remove: async () => {
          group?.delete(callback);
        },
      };
    },
  };
  return {
    ...actual,
    nativeDrawers: () => plugin,
  };
});

import {
  useNativeWorkspace,
  useNativeWorkspacePresentation,
  type NativeWorkspaceContent,
} from "@/lib/capacitor/use-native-workspace";
import { nativeDrawerIsolation, nativeWorkspaceRetirementBarrier } from "@/lib/capacitor/native-drawers";

function makeWalletContent(overrides: Partial<NonNullable<NativeWorkspaceContent["wallet"]>> = {}): NativeWorkspaceContent {
  return {
    workspace: "wallet",
    page: "overview",
    title: "Your cards",
    enabled: true,
    backEnabled: false,
    sections: [],
    tabs: {
      label: "Wallet",
      options: [
        { id: "cards-tab", label: "My cards", selected: true },
        { id: "shared-tab", label: "Shared with me", selected: false },
      ],
    },
    wallet: {
      cards: [
        {
          id: "card-1",
          kind: "payment",
          title: "Travel Visa",
          subtitle: "Visa · •••• 4242",
          network: "Visa",
          last4: "4242",
          holder: "Owner",
          expiry: "12/30",
        },
      ],
      addId: "add",
      addEnabled: true,
      sharedTabId: "shared-tab",
      view: "cards",
      selectedId: null,
      detailVisitId: null,
      closeId: "close",
      detailTitle: "Your cards",
      detailBusy: false,
      ...overrides,
    },
  };
}

describe("useNativeWorkspace Fault 1 recovery & dismissal invariants", () => {
  let seat: HTMLDivElement;
  let originalResizeObserver: typeof ResizeObserver;

  beforeEach(() => {
    mockState.nativeEnabled = true;
    mockState.documentId = crypto.randomUUID();
    mockState.privacy = { generation: 0, shielded: false, appIsActive: true, cause: "inactive" };
    mockState.listeners.clear();
    mockState.getCapabilities.mockReset().mockImplementation(async () => ({
      contractVersion: 1,
      supported: true,
      wholePresentation: true,
      routeWorkspaces: ["wallet"],
      ...nativeDrawerIsolation(),
    }));
    mockState.applyWorkspace.mockReset().mockImplementation(async (state: NativeWorkspaceProjection) => ({
      ...state,
      layoutRevision: state.frame.layoutRevision,
      phase: "active",
      settled: true,
    }));
    mockState.retireWorkspace.mockReset().mockImplementation(async (identity: NativeWorkspaceProjection) => ({
      ...identity,
      updateSequence: 0,
      privacyGeneration: 0,
      layoutRevision: 0,
      phase: "retired",
      settled: true,
    }));
    mockState.confirmWorkspaceChoice.mockReset().mockResolvedValue({ valid: true });
    mockState.settleWorkspaceChoice.mockReset().mockResolvedValue({ valid: true });
    mockState.getWorkspaceState.mockReset().mockResolvedValue({ valid: false });

    seat = document.createElement("div");
    seat.dataset.nativeWorkspaceSeat = "true";
    seat.style.paddingBottom = "0px";
    document.body.append(seat);
    vi.spyOn(seat, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 100,
      width: window.innerWidth,
      height: 500,
    } as DOMRect);
    originalResizeObserver = globalThis.ResizeObserver;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
  });

  afterEach(async () => {
    seat.remove();
    vi.stubGlobal("ResizeObserver", originalResizeObserver);
    publishValidatedAuthSessionOwner(null);
    await nativeWorkspaceRetirementBarrier();
    vi.restoreAllMocks();
  });

  it("RANK #1: exits 'checking' cleanly when auth owner is missing and admits once auth owner publishes", async () => {
    publishValidatedAuthSessionOwner(null);
    function Harness() {
      const presentation = useNativeWorkspacePresentation();
      const phase = useNativeWorkspace({
        owner: "owner-1",
        content: makeWalletContent(),
        actions: new Map(),
        back: () => {},
        current: () => true,
        presentationOwner: presentation.owner,
      });
      return <output data-testid="phase">{phase}:{String(presentation.status.held)}</output>;
    }

    const view = render(<Harness />);
    try {
      // Must NOT stall permanently in "checking" when captureNativeDrawerOwner() is null.
      expect(view.getByTestId("phase")).toHaveTextContent("web:false");
      expect(mockState.applyWorkspace).not.toHaveBeenCalled();

      // Once validated auth owner publishes, useNativeWorkspace must subscribe and admit automatically.
      act(() => {
        publishValidatedAuthSessionOwner("owner-1");
      });
      await waitFor(() => expect(view.getByTestId("phase")).toHaveTextContent("native:true"));
      expect(mockState.applyWorkspace).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });

  it("RANK #1: recovers from 'blocked' via getWorkspaceState readback on focus so held/inert cannot trap Wallet", async () => {
    publishValidatedAuthSessionOwner("owner-blocked");
    let settledRetirement = false;
    mockState.retireWorkspace.mockImplementation(async (identity: NativeWorkspaceProjection) => ({
      ...identity,
      updateSequence: 0,
      privacyGeneration: 0,
      layoutRevision: 0,
      phase: "active",
      settled: false,
    }));
    mockState.getWorkspaceState.mockImplementation(async (identity: NativeWorkspaceProjection) => ({
      ...identity,
      updateSequence: 0,
      privacyGeneration: 0,
      layoutRevision: 0,
      phase: "retired",
      settled: settledRetirement,
    }));

    let revoke!: () => Promise<boolean>;
    function Harness() {
      const presentation = useNativeWorkspacePresentation();
      const phase = useNativeWorkspace({
        owner: "owner-blocked",
        content: makeWalletContent(),
        actions: new Map(),
        back: () => {},
        current: () => true,
        presentationOwner: presentation.owner,
        onRetirementOwner: (fn) => { revoke = fn; },
      });
      return <output data-testid="phase">{phase}:{String(presentation.status.held)}</output>;
    }

    const view = render(<Harness />);
    try {
      await waitFor(() => expect(view.getByTestId("phase")).toHaveTextContent("native:true"));
      await act(async () => {
        expect(await revoke()).toBe(false);
      });
      expect(view.getByTestId("phase")).toHaveTextContent("blocked:true");

      // Native finishes retiring asynchronously; window focus must re-read getWorkspaceState and clear held/inert.
      settledRetirement = true;
      fireEvent.focus(window);
      await waitFor(() => expect(view.getByTestId("phase")).toHaveTextContent("web:false"));
      expect(mockState.getWorkspaceState.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      settledRetirement = true;
      view.unmount();
    }
  });

  it("RANK #2A: never drops a terminal sheet dismissal when isolationGeneration drifts or detailBusy is true", async () => {
    publishValidatedAuthSessionOwner("owner-dismiss");
    const onClose = vi.fn();
    let resolveConfirm!: (value: { valid: boolean }) => void;
    mockState.confirmWorkspaceChoice.mockImplementation(
      () => new Promise<{ valid: boolean }>((resolve) => { resolveConfirm = resolve; }),
    );

    const content = makeWalletContent({
      selectedId: "card-1",
      detailVisitId: "visit-1",
      detailBusy: true,
    });
    const actions = new Map<string, (choice: NativeWorkspaceChoice) => void>([
      ["close", (choice) => { if (choice.dismissed) onClose(); }],
    ]);

    function Harness() {
      const presentation = useNativeWorkspacePresentation();
      const phase = useNativeWorkspace({
        owner: "owner-dismiss",
        content,
        actions,
        back: () => {},
        current: () => true,
        presentationOwner: presentation.owner,
      });
      return <output data-testid="phase">{phase}</output>;
    }

    const view = render(<Harness />);
    try {
      await waitFor(() => expect(view.getByTestId("phase")).toHaveTextContent("native"));
      const state = mockState.applyWorkspace.mock.calls.at(-1)?.[0] as NativeWorkspaceProjection;
      const choice: NativeWorkspaceChoice = {
        documentId: state.documentId,
        ownerEpoch: state.ownerEpoch,
        ownerGeneration: state.ownerGeneration,
        revision: state.revision,
        workspace: state.workspace,
        updateSequence: state.updateSequence,
        privacyGeneration: state.privacyGeneration,
        sequence: 1,
        domain: "wallet-detail",
        detailVisitId: "visit-1",
        dismissed: true,
        action: "row",
        rowId: "close",
      };

      act(() => {
        mockState.listeners.get("workspaceChoice")?.forEach((cb) => cb(choice));
      });
      await waitFor(() => expect(mockState.confirmWorkspaceChoice).toHaveBeenCalledOnce());

      // Isolation generation drifts while confirmWorkspaceChoice is in flight!
      const nextGeneration = nativeDrawerIsolation().generation + 1;
      act(() => {
        mockState.listeners.get("isolationChanged")?.forEach((cb) =>
          cb({ generation: nextGeneration, isolated: false }),
        );
      });

      await act(async () => {
        resolveConfirm({ valid: true });
      });
      await waitFor(() => expect(mockState.settleWorkspaceChoice).toHaveBeenCalledOnce());
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      resolveConfirm?.({ valid: false });
      view.unmount();
    }
  });
});
