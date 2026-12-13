// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const notificationState = vi.hoisted(() => ({
  deliveryMode: "push_active" as "push_active" | "push_blocked" | "inbox_only",
  deliveryDetail: null as string | null,
  retryPushRegistration: vi.fn(),
  isRetryingPushRegistration: false,
}));

const feedPushState = vi.hoisted(() => ({
  model: null as null | {
    permission: NotificationPermission | "unsupported";
    quietNative: boolean;
    alarmPermissionNeeded: boolean;
    enable: ReturnType<typeof vi.fn>;
    isRetryingPushRegistration: boolean;
    isRequestingPermission: boolean;
    permissionUndecidedConfirmed: boolean;
    context: "settings";
    title: string;
    message: string;
    actionLabel: string;
    reasonKey: "default" | "denied" | "quiet" | "alarm" | "reconnect";
  },
}));

const platformState = vi.hoisted(() => ({ native: true }));
const openNotificationSettingsMock = vi.hoisted(() => vi.fn().mockResolvedValue({ opened: true }));

vi.mock("@/lib/capacitor/platform", () => ({
  isNative: () => platformState.native,
}));

vi.mock("@/components/consent/notification-provider", () => ({
  useConsentNotificationState: () => notificationState,
}));

vi.mock("@/components/feed/feed-push-prompt", () => ({
  useFeedPushPrompt: () => feedPushState.model,
}));

vi.mock("@/lib/services/notification-settings-service", () => ({
  NotificationSettingsService: {
    open: openNotificationSettingsMock,
  },
}));

import { ProfileNotificationsSettingsRow } from "@/components/profile/profile-workspace-page";

const WEBAPP_ROOT = path.resolve(__dirname, "../..");

function readWorkspace(relativePath: string): string {
  return fs.readFileSync(path.join(WEBAPP_ROOT, relativePath), "utf8");
}

describe("TestFlight Build 208 A2UI and UX remediation contracts", () => {
  beforeEach(() => {
    notificationState.deliveryMode = "push_active";
    notificationState.deliveryDetail = null;
    notificationState.retryPushRegistration.mockReset();
    notificationState.isRetryingPushRegistration = false;
    feedPushState.model = null;
    platformState.native = true;
    openNotificationSettingsMock.mockClear();
  });

  it("renders a visible interactive Notifications row in Preferences when native push is active", async () => {
    render(<ProfileNotificationsSettingsRow />);
    const row = screen.getByTestId("profile-notifications-row");
    expect(row).toBeTruthy();
    expect(screen.getByTestId("profile-notifications-status").textContent).toBe("On");
    expect(
      screen.getByText("Manage device alerts for messages, shares, and requests."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Device alerts/i }));
    await waitFor(() => expect(openNotificationSettingsMock).toHaveBeenCalledOnce());
  });

  it("renders a visible Turn on action in Preferences Notifications when permission is undecided", async () => {
    const enableMock = vi.fn().mockResolvedValue(undefined);
    notificationState.deliveryMode = "inbox_only";
    platformState.native = false;
    feedPushState.model = {
      permission: "default",
      quietNative: false,
      alarmPermissionNeeded: false,
      enable: enableMock,
      isRetryingPushRegistration: false,
      isRequestingPermission: false,
      permissionUndecidedConfirmed: true,
      context: "settings",
      title: "Allow notifications",
      message: "Notifications are off.",
      actionLabel: "Turn on",
      reasonKey: "default",
    };

    render(<ProfileNotificationsSettingsRow />);
    expect(screen.getByTestId("profile-notifications-row")).toBeTruthy();
    expect(screen.getByText("Allow notifications")).toBeTruthy();
    expect(screen.getByTestId("profile-notifications-status").textContent).toBe("Turn on");

    fireEvent.click(screen.getByRole("button", { name: /Allow notifications/i }));
    await waitFor(() => expect(enableMock).toHaveBeenCalledOnce());
  });

  it("removes the stale development-only env gate from Goals and Schedules in chat workspace", () => {
    const source = readWorkspace("components/agent/agent-chat-workspace.tsx");
    expect(source).not.toContain("resolveDiagnosticEnvironment");
    expect(source).toContain("const conversational = areGoalsAvailable();");
    expect(source).toContain("const conversationalGoals = areGoalsAvailable();");
  });

  it("wires inline Calendar, Messages, and Schedule A2UI intents with Cancel dismissal", () => {
    const source = readWorkspace("components/agent/agent-chat-workspace.tsx");
    expect(source).toContain("handleTranscriptA2uiClickCapture");
    expect(source).toContain("settleA2uiProposalSurface");
    expect(source).toContain('"calendar.confirm_proposal"');
    expect(source).toContain('"calendar.dismiss_proposal"');
    expect(source).toContain('"schedules.dismiss_proposal"');
    expect(source).toContain('"schedules.confirm_proposal"');
    expect(source).toContain('"messages.send_confirm"');
    expect(source).toContain('"messages.cancel_send"');
    expect(source).toContain('settleMessageA2uiSurface(messageId, surfaceId, "Cancelled", "neutral", "schedule_proposal")');
  });

  it("reserves bottom clearance and suppresses the Jump-to-latest pill within 120px of bottom", () => {
    const source = readWorkspace("components/agent/agent-chat-workspace.tsx");
    expect(source).toContain("if (endBelowBand <= 120)");
    expect(source).toContain("nativeLayout.frame.y + 64");
    expect(source).toContain("max(9rem,var(--agent-chat-composer-stack-height,0px)+5rem)");
  });

  it("gives the Wallet inline card network mark a light contrast pill for dark mode legibility", () => {
    const source = readWorkspace("components/agent/agent-chat-workspace.tsx");
    expect(source).toContain('data-testid="agent-chat-wallet-network-badge"');
    expect(source).toContain("bg-white/95");
    expect(source).toContain("dark:bg-white/[0.94]");
  });

  it("hydrates Profile Net Worth Score from the same unlocked financial projection as Chat", () => {
    const profileSource = readWorkspace("components/profile/profile-workspace-page.tsx");
    const paneSource = readWorkspace("components/app-ui/profile-pane.tsx");
    expect(profileSource).toContain("loadAgentTurnFinancialProjection");
    expect(profileSource).toContain("PROFILE_PANE_SHOWN_EVENT");
    expect(profileSource).toContain("hushh:nws-report-hydrated");
    expect(profileSource).toContain('effectiveNwsReport?.netWorth != null && nws.primary?.label === "Connect bank"');
    expect(paneSource).toContain("PkmDomainResourceService.getStaleFirst");
  });
});
