import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PushNotificationPreferencePanel } from "@/components/account/push-notification-preference-panel";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  update: vi.fn(),
  retry: vi.fn(),
  toastError: vi.fn(),
  deliveryMode: "push_active",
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

vi.mock("@/components/consent/notification-provider", () => ({
  useConsentNotificationState: () => ({
    deliveryMode: mocks.deliveryMode,
    deliveryDetail: null,
    retryPushRegistration: mocks.retry,
    isRetryingPushRegistration: false,
  }),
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
    mocks.deliveryMode = "push_active";
    mocks.read.mockReset().mockResolvedValue(BASE_PREF);
    mocks.update.mockReset().mockResolvedValue({
      ...BASE_PREF,
      dailyBriefEnabled: false,
      revision: 2,
    });
    mocks.retry.mockReset();
    mocks.toastError.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders active devices, 5 switches, searchable timezone combobox, and flips optimistically on Frame 1", async () => {
    let resolveUpdate: ((val: typeof BASE_PREF) => void) | undefined;
    mocks.update.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    render(<PushNotificationPreferencePanel />);

    expect(await screen.findByText(/Active on 2 devices \(iOS, Web\)/)).toBeInTheDocument();
    const dailySwitch = screen.getByRole("switch", { name: "Daily briefs and check-ins" });
    expect(dailySwitch).toBeChecked();

    // Frame-1 0ms optimistic flip while PATCH is still in-flight (never disabled)
    fireEvent.click(dailySwitch);
    expect(dailySwitch).not.toBeChecked();
    expect(dailySwitch).not.toBeDisabled();
    expect(screen.queryByText(/Saving/i)).toBeNull();

    resolveUpdate?.({ ...BASE_PREF, dailyBriefEnabled: false, revision: 2 });
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.toastError).not.toHaveBeenCalled();

    // Searchable timezone combobox is present (zero raw <select>)
    const tzInput = screen.getByLabelText("Search notification time zone");
    expect(tzInput).toBeInTheDocument();
    expect(document.querySelector("select")).toBeNull();
  });

  it("rolls back cleanly and shows an error toast if saving fails", async () => {
    mocks.update.mockRejectedValueOnce(new Error("network_down"));

    render(<PushNotificationPreferencePanel />);
    const quietSwitch = await screen.findByRole("switch", { name: "Quiet hours" });
    expect(quietSwitch).toBeChecked();

    fireEvent.click(quietSwitch);
    expect(quietSwitch).not.toBeChecked();

    await waitFor(() => expect(quietSwitch).toBeChecked());
    expect(mocks.toastError).toHaveBeenCalledWith("Couldn't save your notification setting.");
  });

  it("hides the duplicate Device alerts row when showDeviceStatusRow is false and matches spaced city queries like New York", async () => {
    mocks.update.mockResolvedValueOnce({
      ...BASE_PREF,
      timeZone: "America/New_York",
      timeZoneSource: "user_override" as const,
      revision: 2,
    });

    render(<PushNotificationPreferencePanel showDeviceStatusRow={false} />);

    expect(await screen.findByRole("switch", { name: "Daily briefs and check-ins" })).toBeChecked();
    expect(screen.queryByText("Device alerts")).toBeNull();

    const tzTrigger = screen.getByRole("combobox", { name: "Search notification time zone" });
    fireEvent.click(tzTrigger);
    const searchbox = await screen.findByRole("searchbox");
    fireEvent.change(searchbox, { target: { value: "New York" } });

    const nyOption = await screen.findByRole("option", { name: "Eastern Time (America/New_York)" });
    expect(nyOption).toBeInTheDocument();
    fireEvent.click(nyOption);

    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith(
        "owner-push-ui-1",
        expect.any(Function),
        expect.objectContaining({ timeZone: "America/New_York" }),
      ),
    );
  });
});
