import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeDrawerProjection, NativeDrawerSection } from "@/lib/capacitor/native-drawers";
import { validNativeDrawerProjection } from "@/lib/capacitor/native-drawers";
import { ONE_CAPABILITIES } from "@/lib/onboarding/one-capabilities";
import { ONE_SETUP_CAPABILITY_IDS } from "@/lib/onboarding/setup-capability-ids";
import {
  isCapabilitySetupActionable,
  isCapabilitySetupComplete,
  resolveAllCapabilitySetupStates,
  resolveCapabilitySetupState,
  shouldSkipCapabilityStep,
  type CapabilitySetupInputs,
} from "@/lib/services/capability-setup-state-service";
import type { PreVaultUserState } from "@/lib/services/pre-vault-user-state-service";
import { ROUTES } from "@/lib/navigation/routes";
import { profileMenuGroups, type ProfileMenuActions } from "@/components/profile/profile-menu-model";

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  getStatus: vi.fn(),
  start: vi.fn(),
  getCachedBootstrapState: vi.fn(),
  bootstrapState: vi.fn(),
  syncDeclinedCapabilities: vi.fn(),
  declineCapability: vi.fn(),
  toastError: vi.fn(),
  nativePresentationEnabled: false,
  nativeWorkspaceContent: null as {
    sections: readonly NativeDrawerSection[];
    actions: Map<string, (choice: unknown) => void | Promise<unknown>>;
  } | null,
  nativeProfileProject: null as (() => {
    sections: NativeDrawerSection[];
    actions: { rows: Map<string, () => void | Promise<void>>; open: () => void; close: () => void };
  }) | null,
  user: {
    uid: "owner-1",
    getIdToken: vi.fn(async () => "firebase-token"),
  } as { uid: string; getIdToken: ReturnType<typeof vi.fn> } | null,
}));

// The row is off for now. Its own rules still have to hold when it returns.
vi.mock("@/lib/profile/profile-claim-entry", () => ({ PROFILE_CLAIM_ENTRY_SHOWN: true }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mocks.routerPush,
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => ROUTES.ONE_HOME,
}));

vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({
    user: mocks.user,
    userId: mocks.user?.uid ?? null,
  }),
}));

vi.mock("@/lib/services/public-profile-discovery-service", () => ({
  PublicProfileDiscoveryService: {
    getStatus: mocks.getStatus,
    start: mocks.start,
  },
}));

vi.mock("@/lib/services/pre-vault-user-state-service", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/services/pre-vault-user-state-service")
  >();
  class MockPreVaultUserStateService extends actual.PreVaultUserStateService {
    static override getCachedBootstrapState = mocks.getCachedBootstrapState;
    static override bootstrapState = mocks.bootstrapState;
    static override syncDeclinedCapabilities = mocks.syncDeclinedCapabilities;
  }
  return {
    ...actual,
    PreVaultUserStateService: MockPreVaultUserStateService,
  };
});

vi.mock("@hushh/morphy/ui/morphy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hushh/morphy/ui/morphy")>();
  return {
    ...actual,
    morphyToast: {
      ...actual.morphyToast,
      error: mocks.toastError,
    },
  };
});

vi.mock("@/lib/capacitor/native-presentation-policy", () => ({
  customNativePresentationEnabled: () => mocks.nativePresentationEnabled,
}));

vi.mock("@/lib/capacitor/native-interface-revision", () => ({
  useInterfaceRevision: () => 0,
}));

vi.mock("@/lib/capacitor/use-native-workspace", () => ({
  useNativeWorkspacePresentation: () => ({
    status: { phase: "native", held: false, reason: null },
    owner: "owner-1",
    retireForWeb: vi.fn(async () => true),
  }),
  useNativeWorkspace: (args: {
    content: { sections: readonly NativeDrawerSection[] };
    actions: Map<string, (choice: unknown) => void | Promise<unknown>>;
  }) => {
    mocks.nativeWorkspaceContent = {
      sections: args.content.sections,
      actions: args.actions,
    };
    return "native";
  },
}));

vi.mock("@/lib/capacitor/use-native-workspace-handoff", () => ({
  createNativeWorkspaceHandles: (owner: string) => (key: string) => `${owner}:${key}`,
  useNativeWorkspaceHandoff: () => ({
    handoff: vi.fn(async (_c: unknown, _p: unknown, run: () => void) => run()),
    activationRevision: 1,
  }),
}));

vi.mock("@/lib/capacitor/use-native-drawer-presentation", () => ({
  useNativeDrawerPresentation: (args: {
    project: () => {
      sections: NativeDrawerSection[];
      actions: { rows: Map<string, () => void | Promise<void>>; open: () => void; close: () => void };
    };
  }) => {
    mocks.nativeProfileProject = args.project;
    return "native";
  },
}));

vi.mock("@/lib/capacitor/native-drawers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/capacitor/native-drawers")>();
  return {
    ...actual,
    nativeDrawers: () => ({
      getCapabilities: vi.fn(async () => ({
        contractVersion: 1,
        profilePortrait: false,
      })),
    }),
    nativeDrawerAcknowledged: vi.fn(async (p: Promise<unknown>) => p),
  };
});

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: true }),
}));

vi.mock("@/lib/theme/accent", () => ({
  useAccent: () => "blue",
  resolvedAccentHex: () => "#007aff",
}));

vi.mock("@/components/dashboard/one-agent-roster", () => ({
  useOneAgentRosterModel: (props: { userId?: string | null }) => ({
    userId: props.userId ?? "owner-1",
    view: "grid" as const,
    selectView: vi.fn(),
    modes: [],
    visibleModes: [],
  }),
  OneAgentRosterBody: () => <div data-testid="mock-roster" />,
}));

vi.mock("@/components/scheduled-tasks/scheduled-tasks-panel", () => ({
  scheduledStateLabel: () => "Scheduled",
  useScheduledTasksModel: () => ({
    open: false,
    busy: null,
    checking: false,
    status: null,
    message: null,
    placementMessage: null,
    close: vi.fn(),
    control: vi.fn(),
  }),
}));

vi.mock("@/components/account/email-optin-banner", () => ({
  EmailOptInBanner: () => null,
}));

vi.mock("@/components/wallet/wallet-entry-warmup", () => ({
  WalletEntryWarmup: () => null,
}));

import {
  PROFILE_DISCOVERY_DECLINED_ID,
  PreVaultUserStateService,
} from "@/lib/services/pre-vault-user-state-service";
import {
  PublicProfileDiscoveryEntry,
  PublicProfileDiscoveryEntryBody,
  resetPublicProfileDiscoveryEntryStateForTests,
  usePublicProfileDiscoveryEntry,
} from "@/components/profile/public-profile-discovery-card";
import { NativeOneDashboard } from "@/components/dashboard/native-one-dashboard";
import { NativeProfileMenu } from "@/components/profile/native-profile-menu";

function makePreVaultState(
  overrides: Partial<PreVaultUserState> = {},
): PreVaultUserState {
  return {
    userId: "owner-1",
    hasVault: true,
    vaultStatus: "active",
    firstLoginAt: 1,
    lastLoginAt: 2,
    loginCount: 3,
    setupCompleted: true,
    setupSkipped: false,
    setupCompletedAt: 100,
    navSetupCompletedAt: null,
    navSetupSkippedAt: null,
    setupCapabilityIds: [],
    setupCapabilityDeclinedIds: [],
    setupCapabilitiesUpdatedAt: null,
    setupStateUpdatedAt: null,
    oneChatOnboarding: null,
    oneRuntimeSetupChoice: null,
    onboardingJourneyVersion: null,
    onboardingPhase: null,
    onboardingActiveCapability: null,
    onboardingResumeRoute: null,
    onboardingCallbackState: null,
    onboardingCallbackAttemptId: null,
    onboardingJourneyUpdatedAt: null,
    phoneVerified: true,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Fault 3 — Claim your profile cross-device dismissal & Profile pane reachability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPublicProfileDiscoveryEntryStateForTests();
    mocks.user = { uid: "owner-1", getIdToken: vi.fn(async () => "firebase-token") };
    mocks.nativePresentationEnabled = false;
    mocks.nativeWorkspaceContent = null;
    mocks.nativeProfileProject = null;
    mocks.getStatus.mockResolvedValue(null);
    mocks.getCachedBootstrapState.mockReturnValue(null);
    mocks.bootstrapState.mockResolvedValue(makePreVaultState());
    mocks.syncDeclinedCapabilities.mockImplementation(
      async (userId: string, ids: readonly string[]) =>
        makePreVaultState({ userId, setupCapabilityDeclinedIds: [...ids] }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    resetPublicProfileDiscoveryEntryStateForTests();
  });

  it("Condition 5: stays hidden with zero flash while pre-vault dismissal state is unresolved, when already dismissed, or when bootstrap fails", async () => {
    const boot = deferred<PreVaultUserState>();
    mocks.bootstrapState.mockReturnValueOnce(boot.promise);

    const { rerender } = render(<PublicProfileDiscoveryEntry userId="owner-1" />);

    // Discovery status resolves immediately, but pre-vault state is still pending -> MUST NOT flash.
    await waitFor(() => expect(mocks.getStatus).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Claim your profile")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();

    // Pre-vault resolves showing "profile-discovery" already declined on another device -> STILL never shown.
    await act(async () => {
      boot.resolve(
        makePreVaultState({
          setupCapabilityDeclinedIds: [PROFILE_DISCOVERY_DECLINED_ID],
        }),
      );
      await boot.promise;
    });
    expect(screen.queryByText("Claim your profile")).not.toBeInTheDocument();

    // Bootstrap failure -> stays hidden rather than flashing.
    resetPublicProfileDiscoveryEntryStateForTests();
    mocks.bootstrapState.mockRejectedValueOnce(new Error("offline"));
    rerender(<PublicProfileDiscoveryEntry key="fail-case" userId="owner-1" />);
    await waitFor(() => expect(mocks.bootstrapState).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Claim your profile")).not.toBeInTheDocument();
  });

  it("Condition 2: reads FRESH pre-vault state on dismiss, unions with freshly read declined IDs (and falls back to cached state if forced read fails), and preserves profile-discovery in setup-capability-coordinator", async () => {
    // Cached state is stale ([]), while server has ["finance", "gmail"].
    mocks.getCachedBootstrapState.mockReturnValue(
      makePreVaultState({ setupCapabilityDeclinedIds: [] }),
    );
    mocks.bootstrapState.mockResolvedValueOnce(
      makePreVaultState({ setupCapabilityDeclinedIds: ["finance", "gmail"] }),
    );

    render(<PublicProfileDiscoveryEntry userId="owner-1" />);
    const dismissButton = await screen.findByRole("button", { name: "Dismiss" });
    fireEvent.click(dismissButton);

    await waitFor(() => {
      expect(mocks.bootstrapState).toHaveBeenCalledWith("owner-1", { force: true });
      expect(mocks.syncDeclinedCapabilities).toHaveBeenCalledWith("owner-1", [
        "finance",
        "gmail",
        "profile-discovery",
      ]);
    });

    // Forced read fails -> falls back to cached declined IDs without clobbering them.
    vi.clearAllMocks();
    mocks.getCachedBootstrapState.mockReturnValue(
      makePreVaultState({ setupCapabilityDeclinedIds: ["gmail"] }),
    );
    mocks.bootstrapState.mockRejectedValueOnce(new Error("transient read error"));
    mocks.syncDeclinedCapabilities.mockResolvedValueOnce(
      makePreVaultState({ setupCapabilityDeclinedIds: ["gmail", "profile-discovery"] }),
    );

    await PreVaultUserStateService.declineCapability(
      "owner-1",
      PROFILE_DISCOVERY_DECLINED_ID,
    );
    expect(mocks.bootstrapState).toHaveBeenCalledWith("owner-1", { force: true });
    expect(mocks.syncDeclinedCapabilities).toHaveBeenCalledWith("owner-1", [
      "gmail",
      "profile-discovery",
    ]);

    // Verify setup-capability-coordinator spreads journey.setupCapabilityDeclinedIds
    // so declining any setup capability keeps "profile-discovery".
    const coordinatorSource = readFileSync(
      join(process.cwd(), "components/onboarding/setup/setup-capability-coordinator.tsx"),
      "utf8",
    );
    expect(coordinatorSource).toContain("...journey.setupCapabilityDeclinedIds");
  });

  it("Condition 3: profile-discovery never counts as a setup step in capability-setup-state-service or setup catalog", () => {
    expect(ONE_SETUP_CAPABILITY_IDS).not.toContain("profile-discovery");
    expect(ONE_CAPABILITIES.map((cap) => cap.id)).not.toContain("profile-discovery");

    const base: CapabilitySetupInputs = {
      isAuthenticated: true,
      isVaultUnlocked: true,
      preVaultState: makePreVaultState({ setupCapabilityDeclinedIds: [] }),
      kaiProfile: null,
      pendingConsents: 0,
      oauthConnections: {},
    };
    const withDismissedDiscovery: CapabilitySetupInputs = {
      ...base,
      preVaultState: makePreVaultState({
        setupCapabilityDeclinedIds: [PROFILE_DISCOVERY_DECLINED_ID],
      }),
    };

    const baselineStatuses = resolveAllCapabilitySetupStates(base);
    const dismissedStatuses = resolveAllCapabilitySetupStates(withDismissedDiscovery);

    expect(dismissedStatuses).toEqual(baselineStatuses);
    expect(dismissedStatuses.filter(isCapabilitySetupComplete).length).toBe(
      baselineStatuses.filter(isCapabilitySetupComplete).length,
    );
    expect(dismissedStatuses.filter(isCapabilitySetupActionable).length).toBe(
      baselineStatuses.filter(isCapabilitySetupActionable).length,
    );
    expect(dismissedStatuses.filter(shouldSkipCapabilityStep).length).toBe(
      baselineStatuses.filter(shouldSkipCapabilityStep).length,
    );
    // Direct check against capability resolver: "profile-discovery" is not in TERMINAL_SETUP_IDS,
    // so its declined marker never marks any capability as skipped.
    expect(resolveCapabilitySetupState("gmail", withDismissedDiscovery)).toEqual(
      resolveCapabilitySetupState("gmail", base),
    );
  });

  it("Condition 4: hides at once on tap (0ms), stays hidden on failed save with zero error notice, and retries quietly", async () => {
    const syncGate = deferred<PreVaultUserState>();
    mocks.getCachedBootstrapState.mockReturnValue(makePreVaultState());
    mocks.bootstrapState.mockResolvedValue(
      makePreVaultState({ setupCapabilityDeclinedIds: ["calendar"] }),
    );
    mocks.syncDeclinedCapabilities
      .mockReturnValueOnce(syncGate.promise)
      .mockResolvedValueOnce(
        makePreVaultState({
          setupCapabilityDeclinedIds: ["calendar", "profile-discovery"],
        }),
      );

    const { unmount } = render(<PublicProfileDiscoveryEntry userId="owner-1" />);
    const dismissButton = await screen.findByRole("button", { name: "Dismiss" });

    // 0ms hide BEFORE the async save even finishes.
    fireEvent.click(dismissButton);
    expect(screen.queryByText("Claim your profile")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();

    // First save fails: stays hidden with ZERO error alert or toast.
    await act(async () => {
      syncGate.reject(new Error("network offline"));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.syncDeclinedCapabilities).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mocks.toastError).not.toHaveBeenCalled();

    // Stays hidden across Dashboard remount in the same visit even though backend save failed.
    unmount();
    render(<PublicProfileDiscoveryEntry userId="owner-1" />);
    await waitFor(() => expect(mocks.getStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Claim your profile")).not.toBeInTheDocument();

    // Quiet retry when device comes back online.
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mocks.syncDeclinedCapabilities).toHaveBeenCalledTimes(2);
      expect(mocks.syncDeclinedCapabilities).toHaveBeenLastCalledWith("owner-1", [
        "calendar",
        "profile-discovery",
      ]);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("Condition 6 (Web): Dismiss is a real non-nested <button> with >= 44px target and plain label, works for both Claim and Review states without triggering primary action", async () => {
    mocks.getCachedBootstrapState.mockReturnValue(makePreVaultState());
    mocks.getStatus.mockResolvedValueOnce({ job_id: "job-ready", status: "ready" });

    render(<PublicProfileDiscoveryEntry userId="owner-1" />);
    const dismissButton = await screen.findByRole("button", { name: "Dismiss" });
    const primaryButton = screen.getByRole("button", { name: "Review your profile" });

    expect(dismissButton.tagName).toBe("BUTTON");
    expect(dismissButton.getAttribute("type")).toBe("button");
    expect(dismissButton.textContent).toBe("Dismiss");
    expect(dismissButton.className).toContain("min-h-11");
    expect(dismissButton.className).toContain("min-w-11");
    // Zero nested <button> inside <button>.
    expect(dismissButton.parentElement?.closest("button")).toBeNull();
    expect(primaryButton.contains(dismissButton)).toBe(false);

    // Clicking primary when ready navigates via router.push.
    fireEvent.click(primaryButton);
    expect(mocks.routerPush).toHaveBeenCalledWith(ROUTES.ONE_PROFILE_DISCOVERY);
    mocks.routerPush.mockClear();

    // Clicking Dismiss does NOT trigger router.push or open dialog.
    fireEvent.click(dismissButton);
    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText("Review your profile")).not.toBeInTheDocument();
  });

  it("Condition 6 (Native Dashboard): projects an interactive Dismiss row alongside Claim/Review your profile and hides immediately on tap", async () => {
    mocks.nativePresentationEnabled = true;
    mocks.getCachedBootstrapState.mockReturnValue(makePreVaultState());

    render(<NativeOneDashboard userId="owner-1" />);

    await waitFor(() => {
      const utilities = mocks.nativeWorkspaceContent?.sections.find(
        (s) => s.id === "launcher-utilities",
      );
      expect(utilities?.rows.map((r) => r.label)).toEqual([
        "Claim your profile",
        "Dismiss",
      ]);
    });

    const utilities = mocks.nativeWorkspaceContent!.sections.find(
      (s) => s.id === "launcher-utilities",
    )!;
    const dismissRow = utilities.rows.find((r) => r.label === "Dismiss")!;
    expect(dismissRow.readOnly).toBeUndefined();
    expect(dismissRow.enabled).toBe(true);
    const dismissAction = mocks.nativeWorkspaceContent!.actions.get(dismissRow.id);
    expect(dismissAction).toBeTypeOf("function");

    await act(async () => {
      await dismissAction?.({});
    });

    await waitFor(() => {
      const nextUtilities = mocks.nativeWorkspaceContent?.sections.find(
        (s) => s.id === "launcher-utilities",
      );
      expect(nextUtilities).toBeUndefined();
      expect(mocks.syncDeclinedCapabilities).toHaveBeenCalledWith("owner-1", [
        "profile-discovery",
      ]);
    });
  });

  it("Condition 7: Profile pane ignores Dashboard dismissal, renders ONE non-dismissible row on Web and NativeProfileMenu with zero duplicates", async () => {
    // Dismissed in durable pre-vault state AND in session.
    mocks.getCachedBootstrapState.mockReturnValue(
      makePreVaultState({ setupCapabilityDeclinedIds: [PROFILE_DISCOVERY_DECLINED_ID] }),
    );
    mocks.getStatus.mockResolvedValue({ job_id: "job-ready", status: "ready" });

    // Dashboard stays hidden.
    const dashboardHook = renderHook(() => usePublicProfileDiscoveryEntry("owner-1"));
    await waitFor(() => expect(mocks.getStatus).toHaveBeenCalled());
    expect(dashboardHook.result.current.visible).toBe(false);
    dashboardHook.unmount();

    // Profile pane ignores dismissal and renders ONE row without Dismiss button.
    const profileHook = renderHook(() =>
      usePublicProfileDiscoveryEntry("owner-1", { ignoreDismissed: true }),
    );
    await waitFor(() => expect(profileHook.result.current.visible).toBe(true));
    expect(profileHook.result.current.ready).toBe(true);

    render(
      <PublicProfileDiscoveryEntryBody
        model={profileHook.result.current}
        dismissible={false}
      />,
    );
    expect(screen.getAllByRole("button", { name: "Review your profile" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
    profileHook.unmount();

    // NativeProfileMenu projects ONE discovery row passing validNativeDrawerProjection, with zero duplicates.
    const groups = profileMenuGroups(false);
    const actions = Object.fromEntries(
      groups.flatMap((group) => group.entries.map((entry) => [entry.id, vi.fn()])),
    ) as ProfileMenuActions;
    const onOpenDiscovery = vi.fn();

    render(
      <NativeProfileMenu
        owner="owner-1"
        ready
        open
        name="Owner"
        email="owner@example.com"
        groups={groups}
        actions={actions}
        onClose={vi.fn()}
        scoreCard={{ amount: "$100", status: null, onOpen: vi.fn() }}
        profileDiscovery={{ label: "Review your profile", onOpen: onOpenDiscovery }}
      />,
    );

    await waitFor(() => expect(mocks.nativeProfileProject).not.toBeNull());
    const projected = mocks.nativeProfileProject!();
    const discoveryRows = projected.sections
      .flatMap((s) => s.rows)
      .filter((r) => r.label === "Claim your profile" || r.label === "Review your profile");
    expect(discoveryRows).toHaveLength(1);
    expect(discoveryRows[0]).toMatchObject({
      id: "profile-discovery-entry",
      label: "Review your profile",
      chevron: true,
      enabled: true,
    });
    expect(projected.actions.rows.get("profile-discovery-entry")).toBe(onOpenDiscovery);

    const drawerProjection: NativeDrawerProjection = {
      documentId: "profile-doc",
      ownerEpoch: "owner-1",
      ownerGeneration: 1,
      revision: 1,
      family: "profile",
      updateSequence: 1,
      privacyGeneration: 0,
      title: "Profile",
      open: true,
      enabled: true,
      backEnabled: false,
      appearance: "light",
      accentHex: "#007aff",
      foregroundHex: "#000000",
      sections: projected.sections,
    };
    expect(validNativeDrawerProjection(drawerProjection)).toBe(true);

    // Source contract: profile-workspace-page mounts one entry ignoring dismissal with dismissible={false}
    // and passes profileDiscovery to NativeProfilePresentation's menu.
    const profileSource = readFileSync(
      join(process.cwd(), "components/profile/profile-workspace-page.tsx"),
      "utf8",
    );
    expect(profileSource).toContain("ignoreDismissed: true");
    expect(
      profileSource.match(/<PublicProfileDiscoveryEntryBody\b/g),
    ).toHaveLength(1);
    expect(profileSource).toContain("dismissible={false}");
    expect(profileSource).toContain("profileDiscovery: {");
  });
});
