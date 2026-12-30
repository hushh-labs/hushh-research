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
  OneNotificationPermissionDialog,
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
    expect(screen.queryByRole("button", { name: /Turn on|Open settings/ })).toBeNull();
    expect(screen.getByTestId("notification-permission-recovery-steps")).toBeVisible();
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
    render(<FeedPushPrompt />);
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
    render(<FeedPushPrompt />);
    expect(await screen.findByText(/Device alerts or sounds are off/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
    await waitFor(() => expect(state.openSettings).toHaveBeenCalled());
    expect(state.retry).not.toHaveBeenCalled();
  });

  it("offers urgent alarm permission separately when ordinary push already works", async () => {
    state.native = true;
    state.deliveryMode = "push_active";
    state.deliveryDetail = "native_emergency_alarm_not_authorized";
    render(<FeedPushPrompt />);
    expect(state.requestAlarm).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Allow alarms" }));
    await waitFor(() => expect(state.requestAlarm).toHaveBeenCalledOnce());
    expect(state.retry).toHaveBeenCalledOnce();
  });

  it.each(["native_chat_alerts_disabled", "native_chat_sound_disabled"])(
    "keeps %s recovery in the Feed card when ordinary push works",
    async (detail) => {
      state.native = true;
      state.deliveryMode = "push_active";
      state.deliveryDetail = detail;
      render(<FeedPushPrompt />);
      fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
      await waitFor(() => expect(state.openSettings).toHaveBeenCalledOnce());
      expect(state.retry).not.toHaveBeenCalled();
    },
  );

  it("fades a dismissed card without retaining input or crossing owners", () => {
    setPermission("default");
    const view = render(<FeedPushPrompt />);
    const root = () => screen.getByTestId("feed-push-prompt");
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
        view.rerender(<FeedPushPrompt />);
        expect(current).not.toBeInTheDocument();
        expect(exit.cancel).toHaveBeenCalledOnce();
      }
      act(() => exit.onfinish());
      expect(current).not.toBeInTheDocument();
      if (end === "owner") expect(root()).not.toHaveAttribute("inert");
      else {
        state.isVaultUnlocked = true;
        state.userId = "next-" + end;
        view.rerender(<FeedPushPrompt />);
      }
    }
    expect(state.retry).not.toHaveBeenCalled();
  });

  it("keeps the card in flow and persists dismissal across remounts and permission changes per owner", () => {
    setPermission("default");
    const view = render(<FeedPushPrompt />);
    const card = screen.getByTestId("feed-push-prompt");
    expect(view.container).toContainElement(card);
    expect(card).toHaveAttribute("data-notification-prompt-variant", "inline");
    expect(card).not.toHaveClass("fixed");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notification prompt" }));
    expect(window.localStorage.getItem("hushh:one-notification-banner-dismissed:v1:user-1")).toBe("1");
    view.unmount();
    setPermission("denied");
    const next = render(<FeedPushPrompt />);
    expect(screen.queryByTestId("feed-push-prompt")).toBeNull();
    state.userId = "user-2";
    next.rerender(<FeedPushPrompt />);
    expect(screen.getByText(/blocked for One/)).toBeVisible();
    state.userId = "user-1";
    next.rerender(<FeedPushPrompt />);
    expect(screen.queryByTestId("feed-push-prompt")).toBeNull();
    expect(state.retry).not.toHaveBeenCalled();
  });
});

describe("OneNotificationPermissionDialog", () => {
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

  it("never mounts a recovery prompt in the shell", () => {
    for (const permission of ["default", "granted", "denied"] as const) {
      setPermission(permission);
      const view = render(<OneNotificationPermissionDialog pathname="/" />);
      for (const pathname of ["/one", "/one/feed", "/one/gmail", "/one/calendar", "/one/location", "/one/connect", "/people/person-123"]) {
        view.rerender(<OneNotificationPermissionDialog pathname={pathname} />);
        expect(screen.queryByTestId("feed-push-prompt")).toBeNull();
        expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();
      }
      view.unmount();
    }
  });

  it("honors prior persisted dismissals for both the card and the initial permission dialog", async () => {
    vi.useFakeTimers();
    setPermission("default");
    state.deliveryDetail = "permission_default";
    window.localStorage.setItem("hushh:one-notification-banner-dismissed:v1:user-1", "1");
    const view = render(<><OneNotificationPermissionDialog pathname="/one/feed" /><FeedPushPrompt /></>);
    await act(async () => { vi.advanceTimersByTime(400); });
    expect(screen.queryByTestId("feed-push-prompt")).toBeNull();
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
    state.userId = "user-2";
    view.rerender(<><OneNotificationPermissionDialog pathname="/one/feed" /><FeedPushPrompt /></>);
    await act(async () => { vi.advanceTimersByTime(400); });
    expect(screen.getByTestId("one-notification-permission-dialog")).toBeVisible();
  });

  it("shows the one-time Apple-style permission dialog on confirmed undecided state, triggers OS prompt on Allow, and never reopens", async () => {
    vi.useFakeTimers();
    const requestPermission = setPermission("default");
    state.deliveryDetail = "permission_default";

    const { rerender } = render(
      <OneNotificationPermissionDialog pathname="/" />,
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
    rerender(<OneNotificationPermissionDialog pathname="/one" />);
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
  });

  it("persists Not now dismissal and keeps the inline recovery card available in Feed without duplicating while open", async () => {
    vi.useFakeTimers();
    state.native = true;
    state.deliveryMode = "inbox_only";
    state.deliveryDetail = "native_permission_prompt";

    const { unmount } = render(
      <><OneNotificationPermissionDialog pathname="/one/feed" /><FeedPushPrompt /></>,
    );

    // Inline card stays hidden while the one-time dialog is pending/open.
    expect(screen.queryByTestId("feed-push-prompt")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(400);
    });

    expect(screen.getByTestId("one-notification-permission-dialog")).toBeTruthy();
    expect(screen.queryByTestId("feed-push-prompt")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));

    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
    expect(state.retry).not.toHaveBeenCalled();
    // The inline card is available after Not now.
    expect(screen.getByTestId("feed-push-prompt")).toBeTruthy();

    // Even after remounting (e.g. next app launch), the dialog stays dismissed in localStorage.
    unmount();
    render(<OneNotificationPermissionDialog pathname="/" />);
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

    render(<OneNotificationPermissionDialog pathname="/one" />);

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
  });

  it("hides recovery while locked, signed out, loading or awaiting verification", () => {
    setPermission("default");
    state.isVaultUnlocked = false;
    const { rerender } = render(<FeedPushPrompt />);
    expect(screen.queryByTestId("feed-push-prompt")).toBeNull();
    state.isVaultUnlocked = true;
    state.isAuthenticated = false;
    rerender(<FeedPushPrompt />);
    expect(screen.queryByTestId("feed-push-prompt")).toBeNull();
    state.isAuthenticated = true;
    state.authLoading = true;
    rerender(<FeedPushPrompt />);
    expect(screen.queryByTestId("feed-push-prompt")).toBeNull();
    state.authLoading = false;
    state.sessionVerificationRequired = true;
    rerender(<FeedPushPrompt />);
    expect(screen.queryByTestId("feed-push-prompt")).toBeNull();
  });

  it("keeps the inline card mounted in place during retries so layout never bounces", async () => {
    setPermission("granted");
    const { rerender } = render(<FeedPushPrompt />);
    expect(await screen.findByTestId("feed-push-prompt")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    state.isRetryingPushRegistration = true;
    rerender(<FeedPushPrompt />);
    expect(screen.getByTestId("feed-push-prompt")).toBeTruthy();
    expect(screen.getByText("Reconnecting notifications…")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retrying…" })).toBeDisabled();

    state.isRetryingPushRegistration = false;
    rerender(<FeedPushPrompt />);
    expect(screen.getByTestId("feed-push-prompt")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("enforces 12px card typography, 44px tap targets, and ignores duplicate clicks while busy", async () => {
    setPermission("granted");
    const { rerender } = render(<FeedPushPrompt />);
    const retryButton = await screen.findByRole("button", { name: "Retry" });
    expect(retryButton.className).toContain("h-11");
    expect(screen.getByRole("button", { name: "Dismiss notification prompt" }).className).toContain("size-11");
    expect(screen.getByText("Notifications need to reconnect.").className).toContain("text-[12px]");

    fireEvent.click(retryButton);
    expect(state.retry).toHaveBeenCalledTimes(1);

    state.isRetryingPushRegistration = true;
    rerender(<FeedPushPrompt />);
    const busyButton = screen.getByRole("button", { name: "Retrying…" });
    expect(busyButton).toBeDisabled();
    fireEvent.click(busyButton);
    expect(state.retry).toHaveBeenCalledTimes(1);
  });
});
