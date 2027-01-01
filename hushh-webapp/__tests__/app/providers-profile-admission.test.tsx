import { act, fireEvent, render, screen } from "@testing-library/react";
import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setInterfaceApplying } from "@/lib/capacitor/native-interface-revision";
import type { ProfilePaneLocation, ProfilePaneOpenDetail } from "@/lib/navigation/profile-pane";

// Execute the real public Providers shell and Profile pane. Background bridges
// and unrelated chrome have no role in this session-admission regression.
const auth = { isAuthenticated: true, loading: false, sessionVerificationRequired: false, userId: "synthetic-owner" };
const vault = { isVaultUnlocked: true };
const resolveAfterLogin = vi.fn();
const query = new URLSearchParams("profile_pane=1&profile_panel=account");
const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn() };
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
const unrelated: Array<[string, string[]]> = [
  ["@/components/profile/living-memory-bridge", ["LivingMemoryBridge"]],
  ["@/lib/firebase", ["AuthProvider"]],
  ["@/components/connections/contact-invitation-session-provider", ["ContactInvitationSessionProvider"]],
  ["@/components/connections/azure-return-boot-recovery", ["AzureReturnBootRecovery"]],
  ["@/components/onboarding/initial-contacts-bridge", ["InitialContactsBridge"]],
  ["@/lib/progress/step-progress-context", ["StepProgressProvider"]],
  ["@/components/app-ui/step-progress-bar", ["StepProgressBar"]],
  ["@/lib/cache/cache-context", ["CacheProvider"]],
  ["@/components/consent/notification-provider", ["ConsentNotificationProvider"]],
  ["@/components/feed/authenticated-feed-stream", ["AuthenticatedFeedStream"]],
  ["@/components/feed/feed-push-prompt", ["OneNotificationPermissionDialog"]],
  ["@/components/agent/global-voice-action-handlers", ["GlobalVoiceActionHandlers"]],
  ["@/components/profile/profile-identity-voice-refresh", ["ProfileIdentityVoiceRefresh"]],
  ["@/components/agent/global-consent-action-handlers", ["GlobalConsentActionHandlers"]],
  ["@/components/profile/account-lifecycle-step-bridge", ["AccountLifecycleStepBridge"]],
  ["@/components/connections/native-private-google-connector-handoff", ["NativePrivateGoogleConnectorHandoff"]],
  ["@/components/consent/consent-sheet-controller", ["ConsentSheetProvider"]],
  ["@/components/app-ui/top-app-bar", ["AppTopShell"]],
  ["@/components/app-ui/native-workspace-seat", ["NativeWorkspaceSeat"]],
  ["@/components/app-ui/app-edge-back-gesture", ["AppEdgeBackGesture"]],
  ["@/components/app-ui/app-profile-edge-gesture", ["AppProfileEdgeGesture"]],
  ["@/components/ria/layout/ria-aware-route-swipe", ["RiaAwareTopShellRouteSwipe"]],
  ["@/lib/agent/agent-runtime-context", ["AgentRuntimeStateProvider"]],
  ["@/components/agent/siri-one-voice-handoff", ["SiriOneVoiceHandoff"]],
  ["@/components/agent/siri-one-request-handoff", ["SiriOneRequestHandoff"]],
  ["@/components/agent/siri-one-action-handoff", ["SiriOneActionHandoff"]],
  ["@/components/agent/siri-one-entity-index-publisher", ["SiriOneEntityIndexPublisher"]],
  ["@/components/agent/agent-voice-edge-glow", ["AgentVoiceEdgeGlow"]],
  ["@/components/one-location/onboarding/location-onboarding-interaction-surface", ["OneLocationInteractionSurfaceProvider"]],
  ["@/components/app-ui/foundation-public-ambient", ["FoundationPublicAmbient"]],
  ["@/components/agent/agent-owner-gate", ["AgentOwnerGate"]],
  ["@/lib/one-voice/readiness", ["OneVoiceReadinessProvider"]],
  ["@/components/agent/agent-dock", ["AgentDockProvider"]],
  ["@/components/app-ui/ambient-chrome-mask", ["AmbientChromeController"]],
  ["@/components/ui/sonner", ["Toaster"]],
  ["@/components/app-ui/native-feedback-toaster", ["NativeFeedbackToaster"]],
  ["@/components/status-bar-manager", ["StatusBarManager"]],
  ["@/components/keyboard-inset-manager", ["KeyboardInsetManager"]],
  ["@/components/profile/world-model-provider", ["WorldModelProvider"]],
  ["@/components/onboarding/PostAuthOnboardingSyncBridge", ["PostAuthOnboardingSyncBridge"]],
  ["@/components/wallet-card/wallet-profile-bootstrap", ["WalletProfileBootstrap"]],
  ["@/components/onboarding/onboarding-journey-guard", ["OnboardingJourneyGuard"]],
  ["@/components/observability/route-observer", ["ObservabilityRouteObserver"]],
  ["@/components/one-location/location-bus-account-bridge", ["LocationBusAccountBridge"]],
  ["@/lib/persona/persona-context", ["PersonaProvider"]],
  ["@/components/app-ui/native-test-router", ["NativeTestRouter"]],
  ["@/components/ria/ria-surface-scope-sync", ["RiaSurfaceScopeSync"]],
  ["@/components/app-ui/native-test-bootstrap", ["NativeTestBootstrap"]],
  ["@/components/app-ui/native-test-route-status", ["NativeTestRouteStatus"]],
  ["@/components/app-ui/interaction-runtime", ["InteractionRuntime"]],
  ["@/components/agent/agent-app-notifiers", ["AgentAppNotifiers"]],
  ["@/components/app-ui/render-perf-probe", ["RenderPerfProbe"]],
  ["@/components/app-ui/render-perf-profiler", ["RenderPerfProfiler"]],
  ["@/components/app-ui/boot-surface", ["BootRouteCommitted"]],
];
for (const [module, names] of unrelated) {
  vi.doMock(module, () => Object.fromEntries(names.map(name => [name, passthrough])));
}
vi.doMock("@/components/app-ui/app-bottom-shell", () => ({
  AppBottomShell: ({ model }: { model: { navigationHidden: boolean } }) =>
    <div data-testid="bottom-shell" data-navigation-hidden={String(model.navigationHidden)} />,
}));
vi.doMock("@/hooks/use-auth", () => ({ useAuth: () => auth }));
vi.doMock("@/lib/vault/vault-context", () => ({ VaultProvider: passthrough, useVault: () => vault }));
vi.doMock("@/lib/firebase/auth-context", async (original) => ({
  ...await original<typeof import("@/lib/firebase/auth-context")>(),
  useAuth: () => ({ ...auth, user: { uid: auth.userId }, phoneNumber: null }),
}));
vi.doMock("@/lib/services/auth-service", () => ({ AuthService: { getIdTokenWithRetry: async () => "synthetic-token" } }));
vi.doMock("@/lib/services/post-auth-route-service", () => ({ PostAuthRouteService: { resolveAfterLogin } }));
vi.doMock("@/components/vault/vault-lock-guard", () => ({
  VaultLockGuard: ({ children }: { children?: ReactNode }) => vault.isVaultUnlocked ? <>{children}</> : <div>Vault locked</div>,
}));
vi.doMock("@/components/auth/phone-mandate-guard", () => ({ PhoneMandateGuard: passthrough }));
vi.doMock("@/components/onboarding/protected-chat-entry", () => ({ ProtectedChatEntry: passthrough }));
vi.doMock("@/components/agent/agent-chat-workspace", () => ({ AgentChatWorkspace: () => <div>Private chat</div> }));
vi.doMock("@/app/connect/page-client", () => ({ default: () => <div>Private connections</div> }));
function subscribeToHistory(notify: () => void) {
  window.addEventListener("popstate", notify);
  return () => window.removeEventListener("popstate", notify);
}
vi.doMock("next/navigation", () => ({
  usePathname: () => useSyncExternalStore(subscribeToHistory, () => window.location.pathname),
  useSearchParams: () => {
    const search = useSyncExternalStore(subscribeToHistory, () => window.location.search);
    return useMemo(() => new URLSearchParams(search), [search]);
  },
  useRouter: () => router,
}));
vi.doMock("@/hooks/use-identity-verification-status", () => ({ useIdentityVerificationStatus: () => ({ status: null }) }));
vi.doMock("@/components/profile/profile-workspace-page", () => ({
  ProfilePage: ({ paneLocation }: { paneLocation: ProfilePaneLocation }) => <div>{
    paneLocation.panel === "account" ? "Protected Account pane" : `Profile body: ${paneLocation.panel ?? "root"}`
  }</div>,
}));
const addListener = vi.fn(async (_event: string, _listener: (event: { url: string }) => void) => ({ remove: vi.fn() }));
vi.doMock("@capacitor/app", () => ({ App: { addListener, getLaunchUrl: async () => undefined } }));
vi.doMock("@/lib/navigation/android-back", () => ({ useAndroidBack: () => {} }));
vi.doMock("@/lib/navigation/use-scroll-reset", () => ({ useScrollReset: () => {} }));
vi.doMock("@/lib/navigation/web-history-back", () => ({ useWebHistoryBack: () => {} }));
vi.doMock("@/lib/capacitor/native-presentation-policy", () => ({ customNativePresentationEnabled: () => false }));
vi.doMock("@/lib/capacitor/native-navigation", async (original) => ({
  ...await original<typeof import("@/lib/capacitor/native-navigation")>(),
  useNativeNavigationInstalled: () => false, useNativeNavigationScrollFollowing: () => false,
  useNativeNavigationBlocked: () => {}, nativeShellOverlayBlocked: () => false,
}));

// Install mocks before loading the real shell; module transformation is setup,
// outside the unchanged behavioral deadline for recovery and readmission.
const { Providers } = await import("@/app/providers");
const { default: Home } = await import("@/app/page");

beforeEach(() => {
  Object.assign(auth, { isAuthenticated: true, loading: false, sessionVerificationRequired: false, userId: "synthetic-owner" });
  vault.isVaultUnlocked = true;
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/?" + query);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { callback(0); return 1; });
});
afterEach(() => vi.restoreAllMocks());

it("opens Profile on touch without prewarming and still warms on hover or keyboard focus", async () => {
  const { OpenProfileAction } = await import("@/components/app-ui/open-profile-action");
  const cache = await import("@/lib/cache/connector-status-cache");
  const warm = vi.spyOn(cache, "prewarmPrivateGoogleConnectorStatuses").mockResolvedValue(null);
  window.history.replaceState(null, "", "/one");
  vi.mocked(window.requestAnimationFrame).mockImplementation(() => 1);
  const view = render(<Providers><OpenProfileAction /></Providers>);
  const trigger = screen.getByRole("button", { name: "Open Profile" });
  const pointer = (type: string, pointerType: string) => fireEvent(trigger, Object.assign(
    new MouseEvent(type, { bubbles: true, cancelable: true }), { pointerType, isPrimary: true },
  ));
  try {
    pointer("pointerover", "touch");
    expect(warm).not.toHaveBeenCalled();
    expect(screen.queryByText("Profile body: root")).toBeNull();
    pointer("pointerdown", "touch");
    expect(screen.getByTestId("profile-pane")).toHaveAttribute("data-state", "open");
    expect(screen.getByTestId("profile-pane-shell")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close Profile" }));
    pointer("pointerover", "mouse");
    expect(warm).toHaveBeenCalledTimes(1);
    fireEvent.focus(trigger);
    expect(warm).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
  }
});

it("lets a live native link supersede a tab tap between its two frames", async () => {
  const { Capacitor } = await import("@capacitor/core");
  const { requestInternalAppNavigation } = await import("@/lib/utils/browser-navigation");
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  window.history.replaceState(null, "", "/");
  router.replace.mockImplementationOnce((href: string) => window.history.replaceState(null, "", href));
  const view = render(<Providers enableRetainedPrimaryTabs><Home /></Providers>);
  await act(async () => {
    await vi.waitFor(() => expect(addListener).toHaveBeenCalledWith("appUrlOpen", expect.any(Function)));
  });
  const open = addListener.mock.calls.find(([event]) => event === "appUrlOpen")![1];
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.mocked(window.requestAnimationFrame).mockImplementation(callback => {
    frames.set(++id, callback);
    return id;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(key => { frames.delete(key); });
  const advance = () => act(() => {
    for (const [key, callback] of [...frames]) if (frames.delete(key)) callback(performance.now());
  });
  act(() => { requestInternalAppNavigation({ href: "/one/connect", source: "tap", transitionMode: "contextual" }); });
  advance();
  expect(window.location.pathname).toBe("/");
  expect(frames.size).toBeGreaterThan(0);
  const path = "/one/feed?view=history#recent";
  act(() => open({ url: "https://one.hussh.si" + path }));
  expect(router.replace).toHaveBeenCalledWith(path);
  advance();
  expect(window.location.pathname + window.location.search + window.location.hash).toBe(path);
  view.unmount();
});

it("replaces the covered shell once while retaining the route through an interface change", async () => {
  const view = render(<Providers><div>Retained route</div></Providers>);
  await screen.findByText("Protected Account pane");
  const route = screen.getByText("Retained route");
  const original = screen.getByTestId("bottom-shell");
  try {
    act(() => setInterfaceApplying(true));
    expect(original.isConnected).toBe(false);
  } finally {
    act(() => setInterfaceApplying(false));
  }
  expect(screen.getAllByTestId("bottom-shell")).toHaveLength(1);
  expect(screen.getByText("Retained route")).toBe(route);
  expect(await screen.findByText("Protected Account pane")).toBeVisible();
  view.unmount();
});

it("@feature_account_deletion @trace_loop keeps a retained Account URL sealed throughout recovery and resumes only on active admission", async () => {
  const view = render(<Providers><div>Route content</div></Providers>);
  await screen.findByText("Protected Account pane");
  for (const loading of [true, false, false]) {
    auth.loading = loading;
    auth.sessionVerificationRequired = true;
    view.rerender(<Providers><div>Route content</div></Providers>);
    await act(async () => {});
    expect(screen.queryByText("Protected Account pane")).toBeNull();
    expect(window.location.search).toBe("?" + query);
  }
  expect(router.push).not.toHaveBeenCalled();
  expect(router.replace).not.toHaveBeenCalled();
  auth.sessionVerificationRequired = false;
  view.rerender(<Providers><div>Route content</div></Providers>);
  await screen.findByText("Protected Account pane");
  view.unmount();
});

it.each([
  { name: "tap", source: "tap", destination: undefined, location: { panel: null, detail: null } },
  { name: "swipe", source: "native_swipe", destination: undefined, location: { panel: null, detail: null } },
  { name: "explicit connector link", source: "tap", destination: {
    location: { panel: "connectors", detail: "connector:calendar" }, returnsToOrigin: true,
  }, location: { panel: "connectors", detail: "connector:calendar" } },
] satisfies Array<{ name: string; source: "tap" | "native_swipe"; destination: ProfilePaneOpenDetail["destination"]; location: ProfilePaneLocation }>) (
  "reopens Profile from $name after X closes Hosting, honoring only an explicit destination",
  async ({ source, destination, location }) => {
    const { requestProfilePaneOpen, resolveProfilePaneUrlState, profilePanelParentForPresentation } = await import("@/lib/navigation/profile-pane");
    window.history.replaceState(null, "", "/?keep=1&profile_pane=1&profile_panel=hosting");
    const view = render(<Providers><div>Route content</div></Providers>);
    await screen.findByText("Profile body: hosting");
    // Reopen in the same interaction turn: Next may still expose the old
    // Hosting query while the history owner has already committed Close.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Close Profile" }));
      expect(window.location.search).toBe("?keep=1");
      expect(requestProfilePaneOpen(source, undefined, destination)).toBe("opening");
    });
    expect(resolveProfilePaneUrlState(window.location.search)).toEqual({ open: true, location });
    expect(new URLSearchParams(window.location.search).get("keep")).toBe("1");
    if (destination?.returnsToOrigin) expect(profilePanelParentForPresentation("connectors")).toBe(false);
    await screen.findByText(`Profile body: ${location.panel ?? "root"}`);
    view.unmount();
  },
);

// Core sign-in hand-off: the packaged app answers a document load at /login/ with the root page,
// so an admitted person must leave that address or Chat opens without its bottom bar.
it.each([
  { exit: "admission before unlock", search: "", destination: "/", slot: "chat", unlockFirst: false },
  { exit: "admission after unlock", search: "", destination: "/", slot: "chat", unlockFirst: true },
  { exit: "a return address", search: "?redirect=%2Fone%2Fconnect", destination: "/one/connect", slot: "connect", unlockFirst: false },
])("agrees on address, tab and bottom bar when sign-in leaves /login/ through $exit", async ({ search, destination, slot, unlockFirst }) => {
  let admit!: (path: string) => void;
  resolveAfterLogin.mockReturnValue(new Promise<string>(resolve => { admit = resolve; }));
  // The router commits its own address, as Next does. A push would leave /login/ behind Back.
  router.replace.mockImplementation((href: string) => {
    window.history.replaceState(null, "", href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  vault.isVaultUnlocked = false;
  window.history.replaceState(null, "", "/login/" + search);
  const entries = window.history.length;
  const shell = () => <Providers enableRetainedPrimaryTabs><Home /></Providers>;
  const view = render(shell());
  await vi.waitFor(() => expect(resolveAfterLogin).toHaveBeenCalledOnce());
  const unlock = () => { vault.isVaultUnlocked = true; view.rerender(shell()); };
  if (unlockFirst) act(unlock);
  expect(screen.queryByText(/^Private/)).toBeNull();
  await act(async () => admit(destination));
  if (!unlockFirst) {
    expect(screen.queryByText(/^Private/)).toBeNull();
    act(unlock);
  }
  expect(window.location.pathname).toBe(destination);
  expect(screen.getByTestId("bottom-shell")).toHaveAttribute("data-navigation-hidden", "false");
  await vi.waitFor(() => expect(view.container.querySelector(`[data-retained-tab-pane="${slot}"]`)).toBeVisible());
  expect(router.push).not.toHaveBeenCalled();
  expect(window.history.length).toBe(entries);
  view.unmount();
});

it("hides cloud chrome when a signed-in desktop user is inside the local workspace", async () => {
  const { setLocalWorkspaceActive } = await import("@/lib/desktop/local-principal");
  const prevDesktop = window.__HUSHH_DESKTOP__;
  window.__HUSHH_DESKTOP__ = {
    bridgeVersion: 1,
    platform: "macos",
    appVersion: "1.0.0",
    getExecutionTarget: async () => "local",
    setExecutionTarget: async (target) => target,
    getLocalPrincipalState: async () => ({
      mode: "cloud_linked",
      localProfileId: "local-1",
      vaultUnlocked: true,
      cloudPlacement: "private_sandbox",
    }),
    startLocal: async () => ({
      mode: "cloud_linked",
      localProfileId: "local-1",
      vaultUnlocked: true,
      cloudPlacement: "private_sandbox",
    }),
    getKeyringStatus: async () => ({
      backend: "keychain",
      secureAvailable: true,
      ephemeralSessionOnly: false,
    }),
    openExternalAuth: async () => {},
  };
  try {
    vault.isVaultUnlocked = true;
    window.history.replaceState(null, "", "/");
    act(() => setLocalWorkspaceActive(true));
    const view = render(<Providers enableRetainedPrimaryTabs><div>Local shell</div></Providers>);
    expect(screen.getByTestId("bottom-shell")).toHaveAttribute("data-navigation-hidden", "true");
    act(() => setLocalWorkspaceActive(false));
    expect(screen.getByTestId("bottom-shell")).toHaveAttribute("data-navigation-hidden", "false");
    view.unmount();
  } finally {
    act(() => setLocalWorkspaceActive(false));
    if (prevDesktop === undefined) Reflect.deleteProperty(window, "__HUSHH_DESKTOP__");
    else window.__HUSHH_DESKTOP__ = prevDesktop;
  }
});
