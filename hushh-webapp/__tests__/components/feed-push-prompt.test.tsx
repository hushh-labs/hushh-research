import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  native: false,
  deliveryMode: "inbox_only",
  deliveryDetail: null as string | null,
  retry: vi.fn(),
  isRetryingPushRegistration: false,
  openSettings: vi.fn(),
  requestAlarm: vi.fn(),
  isAuthenticated: true,
  authLoading: false,
  sessionVerificationRequired: false,
  userId: "user-1",
  isVaultUnlocked: true,
}));

vi.mock("@capacitor/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@capacitor/core")>()),
  Capacitor: {
    isNativePlatform: () => state.native,
    getPlatform: () => (state.native ? "ios" : "web"),
  },
}));

vi.mock("@/components/consent/notification-provider", () => ({
  useConsentNotificationState: () => ({
    deliveryMode: state.deliveryMode,
    deliveryDetail: state.deliveryDetail,
    retryPushRegistration: state.retry,
    isRetryingPushRegistration: state.isRetryingPushRegistration,
  }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    isAuthenticated: state.isAuthenticated,
    loading: state.authLoading,
    sessionVerificationRequired: state.sessionVerificationRequired,
    userId: state.userId,
  }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: state.isVaultUnlocked,
  }),
}));

vi.mock("@hushh/morphy/ui/button", () => ({
  Button: ({ children, ...props }: Record<string, unknown>) => (
    <button {...(props as object)}>{children as never}</button>
  ),
}));

vi.mock("@/lib/services/notification-settings-service", () => ({
  NotificationSettingsService: { open: state.openSettings },
}));
vi.mock("@/lib/capacitor", () => ({
  HushhNotifications: { requestEmergencySmsAlarmPermission: state.requestAlarm },
}));

import {
  FeedPushPrompt,
  isOneNotificationBannerSuppressedRoute,
  OneAppNotificationBanner,
  resetOneAppNotificationBannerDismissal,
} from "@/components/feed/feed-push-prompt";

function setPermission(permission: NotificationPermission) {
  const requestPermission = vi.fn(async () => "granted" as const);
  Object.defineProperty(window, "Notification", {
    configurable: true,
    value: { permission, requestPermission },
  });
  return requestPermission;
}

describe("FeedPushPrompt", () => {
  beforeEach(() => {
    state.native = false;
    state.deliveryMode = "inbox_only";
    state.deliveryDetail = null;
    state.isRetryingPushRegistration = false;
    state.isAuthenticated = true;
    state.authLoading = false;
    state.sessionVerificationRequired = false;
    state.userId = "user-1";
    state.isVaultUnlocked = true;
    state.retry.mockReset();
    state.openSettings.mockReset();
    state.requestAlarm.mockReset().mockResolvedValue({ supported: true, authorized: true });
    resetOneAppNotificationBannerDismissal();
  });
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, "Notification");
    resetOneAppNotificationBannerDismissal();
  });

  it("asks the browser inside the tap, then registers this device with simple generic copy", async () => {
    const requestPermission = setPermission("default");
    render(<FeedPushPrompt />);

    expect(await screen.findByText("Notifications are off.")).toBeTruthy();
    expect(screen.queryByText(/Save My Soul|location shares|even when the app is closed/i)).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));

    await waitFor(() => expect(state.retry).toHaveBeenCalledTimes(1));
    expect(requestPermission).toHaveBeenCalledTimes(1);
  });

  it("explains a blocked browser instead of offering a dead button", async () => {
    setPermission("denied");
    render(<FeedPushPrompt />);
    expect(await screen.findByText(/blocked for One/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("stays out of the way once push works", () => {
    setPermission("default");
    state.deliveryMode = "push_active";
    const { container, rerender } = render(<FeedPushPrompt />);
    expect(container.innerHTML).toBe("");

    rerender(<FeedPushPrompt />);
    expect(container.innerHTML).toBe("");
  });

  it("stays hidden when notifications are skipped in native test harness", () => {
    state.native = true;
    state.deliveryMode = "push_failed_fallback_active";
    state.deliveryDetail = "native_test_notifications_skipped";
    const { container } = render(<FeedPushPrompt />);
    expect(container.innerHTML).toBe("");
  });

  it("offers registration retry after permission is granted but delivery failed", async () => {
    const requestPermission = setPermission("granted");
    render(<FeedPushPrompt context="chat" />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(state.retry).toHaveBeenCalledOnce();
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("provides native authorization and settings recovery", async () => {
    state.native = true;
    const { rerender } = render(<FeedPushPrompt />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    expect(state.retry).toHaveBeenCalledOnce();
    state.deliveryMode = "push_blocked";
    rerender(<FeedPushPrompt />);
    expect(await screen.findByText("Notifications are off in device settings.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
    await waitFor(() => expect(state.openSettings).toHaveBeenCalledOnce());
  });

  it("keeps notification settings available after a native bridge failure", async () => {
    state.native = true;
    state.deliveryMode = "push_blocked";
    state.openSettings.mockRejectedValueOnce(new Error("bridge detail"))
      .mockResolvedValueOnce({ opened: false }).mockResolvedValueOnce({ opened: true });
    render(<FeedPushPrompt />);
    const open = () => screen.getByRole("button", { name: "Open settings" });
    for (let attempt = 0; attempt < 2; attempt++) {
      fireEvent.click(open());
      expect(await screen.findByText("Couldn’t open notification settings. Try again.")).toBeVisible();
      expect(open()).toBeEnabled();
    }
    fireEvent.click(open());
    expect(await screen.findByText("Notifications are off in device settings.")).toBeVisible();
    expect(state.retry).not.toHaveBeenCalled();
  });

  it("keeps the alarm prompt available when the device request rejects", async () => {
    state.native = true;
    state.deliveryMode = "push_active";
    state.deliveryDetail = "native_emergency_alarm_not_authorized";
    state.requestAlarm.mockRejectedValueOnce(new Error("bridge detail"));
    render(<FeedPushPrompt />);
    fireEvent.click(screen.getByRole("button", { name: "Allow alarms" }));
    expect(await screen.findByText("Couldn’t request alarm permission. Try again.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Allow alarms" })).toBeEnabled();
    expect(state.retry).not.toHaveBeenCalled();
  });

  it("does not hide quiet OS settings behind a successfully registered token", async () => {
    state.native = true;
    state.deliveryMode = "push_active";
    state.deliveryDetail = "native_sound_disabled";
    render(<FeedPushPrompt context="location" />);
    expect(await screen.findByText(/Device alerts or sounds are off/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
    await waitFor(() => expect(state.openSettings).toHaveBeenCalled());
    expect(state.retry).not.toHaveBeenCalled();
  });

  it("offers urgent alarm permission separately when ordinary push already works", async () => {
    state.native = true;
    state.deliveryMode = "push_active";
    state.deliveryDetail = "native_emergency_alarm_not_authorized";
    render(<FeedPushPrompt context="location" />);
    expect(state.requestAlarm).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Allow alarms" }));
    await waitFor(() => expect(state.requestAlarm).toHaveBeenCalledOnce());
    expect(state.retry).toHaveBeenCalledOnce();
  });

  it.each(["native_chat_alerts_disabled", "native_chat_sound_disabled"])(
    "scopes %s recovery to chat while other channels remain enabled",
    async (detail) => {
      state.native = true;
      state.deliveryMode = "push_active";
      state.deliveryDetail = detail;
      const { rerender } = render(<FeedPushPrompt />);
      expect(screen.queryByRole("status")).toBeNull();
      rerender(<FeedPushPrompt context="location" />);
      expect(screen.queryByRole("status")).toBeNull();

      rerender(<FeedPushPrompt context="chat" />);
      fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
      await waitFor(() => expect(state.openSettings).toHaveBeenCalledOnce());
      expect(state.retry).not.toHaveBeenCalled();
    },
  );

  it.each(["inline", "banner"])("fades a dismissed %s prompt without retaining input or crossing owners", kind => {
    setPermission("default");
    const tree = () => kind === "inline"
      ? <FeedPushPrompt context="chat" dismissible />
      : <OneAppNotificationBanner pathname="/one/feed" />;
    const view = render(tree());
    const root = () => screen.getByTestId(kind === "inline" ? "feed-push-prompt" : "one-app-notification-banner");
    for (const end of ["finish", "lock", "owner"]) {
      const current = root();
      const exit = { cancel: vi.fn(), currentTime: 20, onfinish: () => {} };
      const animate = vi.fn(() => exit);
      Object.defineProperty(current, "animate", { value: animate });
      fireEvent.click(screen.getByRole("button", { name: "Dismiss notification prompt" }));
      expect(animate).toHaveBeenCalledOnce();
      expect(current).toHaveAttribute("inert");
      expect(screen.getByTestId("feed-push-prompt")).toHaveClass("pointer-events-none");
      if (end !== "finish") {
        if (end === "lock") {
          state.isVaultUnlocked = false;
          act(() => advanceVaultSessionEpoch());
        } else state.userId = "other-owner";
        view.rerender(tree());
        expect(current).not.toBeInTheDocument();
        expect(exit.cancel).toHaveBeenCalledOnce();
      }
      act(() => exit.onfinish());
      expect(current).not.toBeInTheDocument();
      if (end === "owner") expect(root()).not.toHaveAttribute("inert");
      else {
        state.isVaultUnlocked = true;
        state.userId = "next-" + end;
        view.rerender(tree());
      }
    }
    expect(state.retry).not.toHaveBeenCalled();
  });

  it("allows dismissing chat push prompts and persists dismissal for the user", async () => {
    setPermission("granted");
    const { rerender } = render(<FeedPushPrompt context="chat" dismissible />);
    expect(await screen.findByText("Notifications need to reconnect.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notification prompt" }));
    expect(screen.queryByText("Notifications need to reconnect.")).toBeNull();

    rerender(<FeedPushPrompt context="chat" dismissible />);
    expect(screen.queryByText("Notifications need to reconnect.")).toBeNull();
  });
});

describe("OneAppNotificationBanner", () => {
  beforeEach(() => {
    state.native = false;
    state.deliveryMode = "inbox_only";
    state.deliveryDetail = null;
    state.isRetryingPushRegistration = false;
    state.isAuthenticated = true;
    state.authLoading = false;
    state.sessionVerificationRequired = false;
    state.userId = "user-1";
    state.isVaultUnlocked = true;
    state.retry.mockReset();
    state.openSettings.mockReset();
    resetOneAppNotificationBannerDismissal();
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    Reflect.deleteProperty(window, "Notification");
    resetOneAppNotificationBannerDismissal();
  });

  it("sits in the same column as the page under it", async () => {
    setPermission("granted");
    const { rerender } = render(<OneAppNotificationBanner pathname="/one/gmail" />);
    const column = async (pathname: string) => {
      rerender(<OneAppNotificationBanner pathname={pathname} />);
      return (await screen.findByTestId("one-app-notification-banner")).className;
    };
    // Agent-column pages: Mail, Calendar, Wallet, Files and Feed (Location suppresses the banner).
    for (const pathname of ["/one/gmail", "/one/calendar", "/one/wallet", "/one/files", "/one/feed"]) {
      const className = await column(pathname);
      expect(className, pathname).toContain("max-w-[var(--app-shell-agent)]");
      expect(className, pathname).not.toContain("max-w-[var(--app-shell-reading)]");
    }
  });

  it("renders compactly on eligible One routes, stays suppressed on /one/location, and persists dismissal", async () => {
    setPermission("default");
    const { rerender } = render(<OneAppNotificationBanner pathname="/one/feed" />);
    expect(await screen.findByTestId("one-app-notification-banner")).toBeTruthy();
    expect(screen.getByText("Notifications are off.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn on" }).getAttribute("data-voice-control-id")).toBeNull();

    // Location suppresses the global banner from its main card flow (Fix 7 / I1).
    rerender(<OneAppNotificationBanner pathname="/one/location" />);
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();

    rerender(<OneAppNotificationBanner pathname="/one/feed" />);
    const dismissButton = screen.getByRole("button", { name: "Dismiss notification prompt" });
    fireEvent.click(dismissButton);
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();

    // Dismissal persists across route navigation and even if permission state shifts to denied.
    setPermission("denied");
    rerender(<OneAppNotificationBanner pathname="/one/messages" />);
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();
  });

  it("stays hidden on Chat, /one home, Consent Center, Location, and Connect routes", () => {
    setPermission("default");
    for (const suppressedPath of [
      "/",
      "/agent",
      "/one",
      "/one/consent",
      "/one/consents",
      "/consents",
      "/one/location",
      "/one/location/map",
      "/one/connect",
      "/one/connect/settings",
      "/connect",
    ]) {
      expect(isOneNotificationBannerSuppressedRoute(suppressedPath)).toBe(true);
      const { unmount } = render(<OneAppNotificationBanner pathname={suppressedPath} />);
      expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();
      unmount();
    }

    for (const allowedPath of ["/one/feed", "/one/messages", "/one/calendar"]) {
      expect(isOneNotificationBannerSuppressedRoute(allowedPath)).toBe(false);
    }
  });

  it("shows the one-time Apple-style permission dialog on confirmed undecided state, triggers OS prompt on Allow, and never reopens", async () => {
    vi.useFakeTimers();
    const requestPermission = setPermission("default");
    state.deliveryDetail = "permission_default";

    const { rerender } = render(
      <OneAppNotificationBanner enabled={false} dialogEnabled pathname="/" />,
    );

    // Compact banner stays suppressed on Chat, and dialog waits for settle delay.
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(400);
    });

    expect(screen.getByTestId("one-notification-permission-dialog")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Allow notifications?" })).toBeTruthy();
    expect(screen.getByText("You can change this anytime in Settings.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Not now" }).className).toContain("h-11");
    expect(screen.getByRole("button", { name: "Allow" }).className).toContain("h-11");

    fireEvent.click(screen.getByRole("button", { name: "Allow" }));

    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
    expect(requestPermission).toHaveBeenCalledTimes(1);

    await act(async () => {
      await Promise.resolve();
    });
    expect(state.retry).toHaveBeenCalledTimes(1);

    // Re-mounting after Allow does not re-open the one-time dialog.
    rerender(<OneAppNotificationBanner enabled={false} dialogEnabled pathname="/one" />);
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
  });

  it("persists Not now dismissal and keeps the compact recovery strip available on eligible pages without duplicating while open", async () => {
    vi.useFakeTimers();
    state.native = true;
    state.deliveryMode = "inbox_only";
    state.deliveryDetail = "native_permission_prompt";

    const { unmount } = render(
      <OneAppNotificationBanner enabled dialogEnabled pathname="/one/feed" />,
    );

    // Compact strip stays hidden while the one-time dialog is pending/open.
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(400);
    });

    expect(screen.getByTestId("one-notification-permission-dialog")).toBeTruthy();
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));

    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
    expect(state.retry).not.toHaveBeenCalled();
    // On an eligible page like /one/feed, the quiet compact strip is available after Not now.
    expect(screen.getByTestId("one-app-notification-banner")).toBeTruthy();

    // Even after remounting (e.g. next app launch), the dialog stays dismissed in localStorage.
    unmount();
    render(<OneAppNotificationBanner enabled={false} dialogEnabled pathname="/" />);
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
  });

  it("does not flash the permission dialog before native OS permission status is confirmed", async () => {
    vi.useFakeTimers();
    state.native = true;
    state.deliveryMode = "inbox_only";
    state.deliveryDetail = null;

    render(<OneAppNotificationBanner enabled={false} dialogEnabled pathname="/one" />);

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
  });

  it("stays hidden while the vault is locked or when explicitly disabled", () => {
    setPermission("default");
    state.isVaultUnlocked = false;
    const { rerender } = render(<OneAppNotificationBanner pathname="/one/feed" />);
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();

    state.isVaultUnlocked = true;
    rerender(<OneAppNotificationBanner enabled={false} pathname="/one/feed" />);
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();
  });

  it("keeps the compact banner mounted in place during retries so layout never bounces", async () => {
    setPermission("granted");
    const { rerender } = render(<OneAppNotificationBanner pathname="/one/files" />);
    expect(await screen.findByTestId("one-app-notification-banner")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    state.isRetryingPushRegistration = true;
    rerender(<OneAppNotificationBanner pathname="/one/files" />);
    expect(screen.getByTestId("one-app-notification-banner")).toBeTruthy();
    expect(screen.getByText("Reconnecting notifications…")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retrying…" })).toBeDisabled();

    state.isRetryingPushRegistration = false;
    rerender(<OneAppNotificationBanner pathname="/one/files" />);
    expect(screen.getByTestId("one-app-notification-banner")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("enforces 12px banner typography, 44px tap targets, and ignores duplicate clicks while busy", async () => {
    setPermission("granted");
    const { rerender } = render(<OneAppNotificationBanner pathname="/one/files" />);
    const retryButton = await screen.findByRole("button", { name: "Retry" });
    expect(retryButton.className).toContain("h-11");
    expect(screen.getByRole("button", { name: "Dismiss notification prompt" }).className).toContain("size-11");
    expect(screen.getByText("Notifications need to reconnect.").className).toContain("text-[12px]");

    fireEvent.click(retryButton);
    expect(state.retry).toHaveBeenCalledTimes(1);

    state.isRetryingPushRegistration = true;
    rerender(<OneAppNotificationBanner pathname="/one/files" />);
    const busyButton = screen.getByRole("button", { name: "Retrying…" });
    expect(busyButton).toBeDisabled();
    fireEvent.click(busyButton);
    expect(state.retry).toHaveBeenCalledTimes(1);
  });

  it("suppresses the reconnect banner on /people/[id] routes", () => {
    setPermission("granted");
    render(<OneAppNotificationBanner pathname="/people/person-123" />);
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();
  });

  it("portals the compact banner as a fixed top-center frosted glass pill outside page flow", async () => {
    setPermission("default");
    const { container } = render(<OneAppNotificationBanner pathname="/one/feed" />);
    const overlay = await screen.findByTestId("one-app-notification-banner");
    const pill = screen.getByTestId("feed-push-prompt");
    expect(container.contains(overlay)).toBe(false);
    expect(document.body.contains(overlay)).toBe(true);
    expect(overlay.className).toContain("fixed");
    expect(overlay.className).toContain("pointer-events-none");
    expect(pill.className).toContain("pointer-events-auto");
    expect(pill.className).toContain("rounded-full");
    expect(pill.className).toContain("h-[42px]");
  });

  it("floats 8px below the top shell plus Feed route-extension tab strip with zero overlap", async () => {
    setPermission("default");
    const topShell = document.createElement("div");
    topShell.setAttribute("data-testid", "app-top-shell-layout");
    topShell.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        right: 1280,
        bottom: 60,
        width: 1280,
        height: 60,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const extension = document.createElement("div");
    extension.setAttribute("data-testid", "top-bar-route-extension");
    extension.getBoundingClientRect = () =>
      ({
        top: 64,
        left: 240,
        right: 1040,
        bottom: 100,
        width: 800,
        height: 36,
        x: 240,
        y: 64,
        toJSON: () => ({}),
      }) as DOMRect;
    topShell.appendChild(extension);
    document.body.appendChild(topShell);

    try {
      render(<OneAppNotificationBanner pathname="/one/feed" />);
      const overlay = await screen.findByTestId("one-app-notification-banner");
      expect(overlay.style.top).toBe("108px");
    } finally {
      topShell.remove();
    }
  });
});
