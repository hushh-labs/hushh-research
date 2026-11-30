import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  native: false,
  deliveryMode: "inbox_only",
  deliveryDetail: null as string | null,
  retry: vi.fn(),
  openSettings: vi.fn(),
  requestAlarm: vi.fn(),
  isAuthenticated: true,
  authLoading: false,
  sessionVerificationRequired: false,
  userId: "user-1",
  isVaultUnlocked: true,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => state.native },
}));

vi.mock("@/components/consent/notification-provider", () => ({
  useConsentNotificationState: () => ({
    deliveryMode: state.deliveryMode,
    deliveryDetail: state.deliveryDetail,
    retryPushRegistration: state.retry,
    isRetryingPushRegistration: false,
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

vi.mock("@/lib/morphy-ux/button", () => ({
  Button: ({ children, ...props }: Record<string, unknown>) => (
    <button {...(props as object)}>{children as never}</button>
  ),
}));

vi.mock("@/lib/services/notification-settings-service", () => ({ NotificationSettingsService: { open: state.openSettings } }));
vi.mock("@/lib/capacitor", () => ({ HushhNotifications: { requestEmergencySmsAlarmPermission: state.requestAlarm } }));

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

  it("asks the browser inside the tap, then registers this device with generalized One copy", async () => {
    const requestPermission = setPermission("default");
    render(<FeedPushPrompt />);

    expect(
      await screen.findByText(/Turn on One notifications for messages, requests, and updates\./i),
    ).toBeTruthy();
    expect(screen.queryByText(/Save My Soul|location shares/i)).toBeNull();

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
    fireEvent.click(await screen.findByRole("button", { name: "Open settings" }));
    await waitFor(() => expect(state.openSettings).toHaveBeenCalledOnce());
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
});

describe("OneAppNotificationBanner", () => {
  beforeEach(() => {
    state.native = false;
    state.deliveryMode = "inbox_only";
    state.deliveryDetail = null;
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
    cleanup();
    Reflect.deleteProperty(window, "Notification");
    resetOneAppNotificationBannerDismissal();
  });

  it("renders compactly on eligible One routes, exposes Location voice recovery on /one/location, and syncs session dismissal", async () => {
    setPermission("default");
    const { rerender } = render(<OneAppNotificationBanner pathname="/one/feed" />);
    expect(await screen.findByTestId("one-app-notification-banner")).toBeTruthy();
    expect(screen.getByText(/Turn on One notifications for messages, requests, and updates\./i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn on" }).getAttribute("data-voice-control-id")).toBeNull();

    rerender(<OneAppNotificationBanner pathname="/one/location" />);
    expect(screen.getByRole("button", { name: "Turn on" }).getAttribute("data-voice-control-id")).toBe(
      "one-location-notification-recovery",
    );

    const dismissButton = screen.getByRole("button", { name: "Dismiss notification prompt" });
    fireEvent.click(dismissButton);
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();

    rerender(<OneAppNotificationBanner pathname="/one/messages" />);
    expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();
  });

  it("stays hidden on Chat, /one home, and Connect routes", () => {
    setPermission("default");
    for (const suppressedPath of ["/", "/agent", "/one", "/one/connect", "/one/connect/settings", "/connect"]) {
      expect(isOneNotificationBannerSuppressedRoute(suppressedPath)).toBe(true);
      const { unmount } = render(<OneAppNotificationBanner pathname={suppressedPath} />);
      expect(screen.queryByTestId("one-app-notification-banner")).toBeNull();
      unmount();
    }

    for (const allowedPath of ["/one/feed", "/one/location", "/one/messages", "/one/calendar"]) {
      expect(isOneNotificationBannerSuppressedRoute(allowedPath)).toBe(false);
    }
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
});
