import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PushNotificationPreferencePanel } from "@/components/account/push-notification-preference-panel";

type MockPromptModel = {
  permission: "default" | "granted" | "denied";
  quietNative: boolean;
  alarmPermissionNeeded: boolean;
  enable: ReturnType<typeof vi.fn>;
  isRetryingPushRegistration: boolean;
  isRequestingPermission: boolean;
  message: string;
  actionLabel: string;
} | null;

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  update: vi.fn(),
  enable: vi.fn(),
  toastError: vi.fn(),
  pushPrompt: null as MockPromptModel,
}));

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => false,
      getPlatform: () => "web",
    },
  };
});

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    userId: "owner-push-ui-1",
    isAuthenticated: true,
    loading: false,
  }),
}));

vi.mock("@/components/feed/feed-push-prompt", () => ({
  useFeedPushPrompt: () => mocks.pushPrompt,
}));

vi.mock("@/lib/services/push-notification-preference-service", () => ({
  PushNotificationPreferenceService: {
    read: mocks.read,
    update: mocks.update,
  },
}));

vi.mock("@hushh/morphy/ui/morphy", () => ({
  morphyToast: {
    error: mocks.toastError,
  },
}));

vi.mock("@hushh/morphy/ui/button", () => ({
  Button: ({ children, ...props }: Record<string, unknown>) => (
    <button {...(props as object)}>{children as never}</button>
  ),
}));

const BASE_PREF = {
  messagesAndRequestsEnabled: true,
  agentActivityEnabled: true,
  dailyBriefEnabled: true,
  nudgesAndUnfinishedWorkEnabled: true,
  quietHoursEnabled: true,
  quietHoursStart: 22,
  quietHoursEnd: 8,
  timeZone: "Asia/Kolkata",
  timeZoneSource: "auto_detected" as const,
  mutedSubagents: [],
  revision: 1,
  registeredDeviceCount: 2,
  registeredPlatforms: ["ios", "web"],
  dailySlotLimit: 6,
  collapseTrayEnabled: true,
};

describe("PushNotificationPreferencePanel", () => {
  beforeEach(() => {
    mocks.pushPrompt = null;
    mocks.read.mockReset().mockResolvedValue(BASE_PREF);
    mocks.update.mockReset().mockResolvedValue({
      ...BASE_PREF,
      messagesAndRequestsEnabled: false,
      agentActivityEnabled: false,
      dailyBriefEnabled: false,
      nudgesAndUnfinishedWorkEnabled: false,
      revision: 2,
    });
    mocks.enable.mockReset().mockResolvedValue(undefined);
    mocks.toastError.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders exactly one unified Push notifications switch and flips all categories optimistically on Frame 1", async () => {
    let resolveUpdate: ((val: typeof BASE_PREF) => void) | undefined;
    mocks.update.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    render(<PushNotificationPreferencePanel />);

    const pushSwitch = await screen.findByRole("switch", { name: "Push notifications" });
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(screen.getAllByTestId("settings-row")).toHaveLength(1);
    expect(pushSwitch).toBeChecked();

    // Frame-1 0ms optimistic flip while PATCH is still in-flight (never disabled)
    fireEvent.click(pushSwitch);
    expect(pushSwitch).not.toBeChecked();
    expect(pushSwitch).not.toBeDisabled();
    expect(screen.queryByText(/Saving/i)).toBeNull();

    resolveUpdate?.({
      ...BASE_PREF,
      messagesAndRequestsEnabled: false,
      agentActivityEnabled: false,
      dailyBriefEnabled: false,
      nudgesAndUnfinishedWorkEnabled: false,
      revision: 2,
    });
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith(
        "owner-push-ui-1",
        expect.any(Function),
        expect.objectContaining({
          messagesAndRequestsEnabled: false,
          agentActivityEnabled: false,
          dailyBriefEnabled: false,
          nudgesAndUnfinishedWorkEnabled: false,
          expectedRevision: 1,
        }),
      ),
    );
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("enables all categories and triggers OS permission prompt in one tap when notifications are not yet allowed", async () => {
    mocks.pushPrompt = {
      permission: "default",
      quietNative: false,
      alarmPermissionNeeded: false,
      enable: mocks.enable,
      isRetryingPushRegistration: false,
      isRequestingPermission: false,
      message: "Notifications are off.",
      actionLabel: "Turn on",
    };
    mocks.read.mockResolvedValueOnce({
      ...BASE_PREF,
      dailyBriefEnabled: false,
      nudgesAndUnfinishedWorkEnabled: false,
    });
    mocks.update.mockResolvedValueOnce({
      ...BASE_PREF,
      revision: 2,
    });

    render(<PushNotificationPreferencePanel />);

    const pushSwitch = await screen.findByRole("switch", { name: "Push notifications" });
    expect(screen.getAllByTestId("settings-row")).toHaveLength(1);
    expect(pushSwitch).not.toBeChecked();

    fireEvent.click(pushSwitch);

    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith(
        "owner-push-ui-1",
        expect.any(Function),
        expect.objectContaining({
          messagesAndRequestsEnabled: true,
          agentActivityEnabled: true,
          dailyBriefEnabled: true,
          nudgesAndUnfinishedWorkEnabled: true,
          quietHoursEnabled: true,
          expectedRevision: 1,
        }),
      ),
    );
    expect(mocks.enable).toHaveBeenCalledTimes(1);
  });

  it("shows a single Open settings action when notifications are blocked in OS or browser settings", async () => {
    mocks.pushPrompt = {
      permission: "denied",
      quietNative: false,
      alarmPermissionNeeded: false,
      enable: mocks.enable,
      isRetryingPushRegistration: false,
      isRequestingPermission: false,
      message: "Notifications are off in device settings.",
      actionLabel: "Open settings",
    };

    render(<PushNotificationPreferencePanel />);

    const openBtn = await screen.findByRole("button", { name: "Open settings" });
    expect(screen.getAllByTestId("settings-row")).toHaveLength(1);
    expect(screen.queryByRole("switch")).toBeNull();

    fireEvent.click(openBtn);
    expect(mocks.enable).toHaveBeenCalledTimes(1);
  });

  it("rolls back cleanly and shows an error toast if saving fails", async () => {
    mocks.update.mockRejectedValueOnce(new Error("network_down"));

    render(<PushNotificationPreferencePanel />);
    const pushSwitch = await screen.findByRole("switch", { name: "Push notifications" });
    expect(pushSwitch).toBeChecked();

    fireEvent.click(pushSwitch);
    expect(pushSwitch).not.toBeChecked();

    await waitFor(() => expect(pushSwitch).toBeChecked());
    expect(mocks.toastError).toHaveBeenCalledWith("Couldn't save your notification setting.");
  });
});
