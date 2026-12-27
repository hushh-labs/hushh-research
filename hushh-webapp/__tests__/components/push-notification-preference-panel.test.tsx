import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  dailyBriefEnabled: false,
  nudgesAndUnfinishedWorkEnabled: false,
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

  it("shows migration 504 defaults and never labels live messages paused", async () => {
    render(<PushNotificationPreferencePanel />);
    expect(await screen.findByRole("switch", { name: "Push notifications" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Daily briefs" })).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "Return reminders" })).not.toBeChecked();
    expect(screen.queryByText(/paused/i)).toBeNull();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("reports delivery when messages alone are enabled", async () => {
    mocks.read.mockResolvedValueOnce({ ...BASE_PREF, agentActivityEnabled: false });
    render(<PushNotificationPreferencePanel />);
    expect(await screen.findByRole("switch", { name: "Push notifications" })).toBeChecked();
    expect(screen.getByText("Messages and requests only.")).toBeInTheDocument();
  });

  it("keeps the last tap visible and saves it with the confirmed revision", async () => {
    let finish!: (value: typeof BASE_PREF) => void;
    mocks.update.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    mocks.update.mockResolvedValueOnce({ ...BASE_PREF, revision: 3 });
    render(<PushNotificationPreferencePanel />);
    const toggle = await screen.findByRole("switch", { name: "Push notifications" });
    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(toggle).not.toBeDisabled();
    expect(mocks.update.mock.calls[0]![2]).toEqual({
      messagesAndRequestsEnabled: false,
      agentActivityEnabled: false,
      expectedRevision: 1,
    });
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(mocks.update).toHaveBeenCalledTimes(1);
    await act(async () => finish({
      ...BASE_PREF,
      messagesAndRequestsEnabled: false,
      agentActivityEnabled: false,
      revision: 2,
    }));
    expect(toggle).toBeChecked();
    expect(mocks.update.mock.calls[1]![2]).toEqual({
      messagesAndRequestsEnabled: true,
      agentActivityEnabled: true,
      expectedRevision: 2,
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("rolls back a failed save without losing a later independent choice", async () => {
    let fail!: (error: Error) => void;
    mocks.update.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    mocks.update.mockResolvedValueOnce({ ...BASE_PREF, dailyBriefEnabled: true, revision: 2 });
    render(<PushNotificationPreferencePanel />);
    const push = await screen.findByRole("switch", { name: "Push notifications" });
    const briefs = screen.getByRole("switch", { name: "Daily briefs" });
    fireEvent.click(push);
    fireEvent.click(briefs);
    expect(push).not.toBeChecked();
    expect(briefs).toBeChecked();
    await act(async () => fail(new Error("network_down")));
    expect(push).toBeChecked();
    expect(briefs).toBeChecked();
    expect(mocks.update.mock.calls[1]![2]).toEqual({ dailyBriefEnabled: true, expectedRevision: 1 });
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Daily briefs", "dailyBriefEnabled"],
    ["Return reminders", "nudgesAndUnfinishedWorkEnabled"],
  ])("changes only the explicit %s choice", async (label, field) => {
    mocks.update.mockResolvedValueOnce({ ...BASE_PREF, [field]: true, revision: 2 });
    render(<PushNotificationPreferencePanel />);
    const toggle = await screen.findByRole("switch", { name: label });
    await act(async () => { fireEvent.click(toggle); });
    expect(toggle).toBeChecked();
    expect(mocks.update.mock.calls[0]![2]).toEqual({ [field]: true, expectedRevision: 1 });
    expect(mocks.enable).not.toHaveBeenCalled();
  });

  it("requests device permission without opting into proactive alerts or quiet hours", async () => {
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
    mocks.read.mockResolvedValueOnce({ ...BASE_PREF, quietHoursEnabled: false });
    mocks.update.mockResolvedValueOnce({ ...BASE_PREF, quietHoursEnabled: false, revision: 2 });
    render(<PushNotificationPreferencePanel />);
    const toggle = await screen.findByRole("switch", { name: "Push notifications" });
    expect(toggle).not.toBeChecked();
    await act(async () => { fireEvent.click(toggle); });
    expect(mocks.update.mock.calls[0]![2]).toEqual({
      messagesAndRequestsEnabled: true,
      agentActivityEnabled: true,
      expectedRevision: 1,
    });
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
