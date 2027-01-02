import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { RetainedTabActiveProvider } from "@/components/app-ui/retained-tab-activity-context";
import { EmailOptInBanner } from "@/components/account/email-optin-banner";
import { LifecycleEmailPreferencePanel } from "@/components/account/lifecycle-email-preference-panel";
import {
  MarketingPreferencePanel,
  PRODUCT_UPDATES_TITLE,
} from "@/components/account/marketing-preference-panel";
import {
  EMAIL_MASTER_TITLE,
  UnifiedEmailPreferencesPanel,
} from "@/components/account/unified-email-preferences-panel";
import { useLifecycleEmailPreference } from "@/components/account/use-lifecycle-email-preference";
import { useMarketingPreference } from "@/components/account/use-marketing-preference";
import {
  OneNotificationPermissionDialog,
  resetOneAppNotificationBannerDismissal,
} from "@/components/feed/feed-push-prompt";
import { resetOnePermissionPromptGate } from "@/lib/notifications/one-permission-prompt-gate";
import { saveLiveShareEntries } from "@/lib/one-location/live-share-session";

const mocks = vi.hoisted(() => ({
  token: vi.fn(),
  fetch: vi.fn(),
  toast: vi.fn(),
  dismiss: vi.fn(),
  retryPush: vi.fn(),
  pathname: "/one",
  userId: "owner-banner-1" as string | null,
  notificationDeliveryDetail: "permission_default" as string | null,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: mocks.userId ? { uid: mocks.userId } : null,
    userId: mocks.userId,
    isAuthenticated: Boolean(mocks.userId),
    loading: false,
    sessionVerificationRequired: false,
  }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: true,
  }),
}));
vi.mock("@/components/consent/notification-provider", () => ({
  useConsentNotificationState: () => ({
    deliveryMode: "inbox_only",
    deliveryDetail: mocks.notificationDeliveryDetail,
    retryPushRegistration: mocks.retryPush,
    isRetryingPushRegistration: false,
  }),
}));
vi.mock("@/lib/services/notification-settings-service", () => ({
  NotificationSettingsService: { open: vi.fn() },
}));
vi.mock("@/lib/capacitor", () => ({
  HushhNotifications: { requestEmergencySmsAlarmPermission: vi.fn() },
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getFirebaseIdTokenForOwner: mocks.token, apiFetch: mocks.fetch },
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
vi.mock("@/lib/capacitor/session-privacy", () => ({
  nativePrivacyObservation: () => ({
    epoch: 0,
    state: { generation: 0, appIsActive: true, shielded: false },
  }),
  subscribeNativePrivacyObservation: () => () => undefined,
}));
vi.mock("@hushh/morphy/ui/morphy", () => ({
  morphyToast: { promise: mocks.toast, dismiss: mocks.dismiss },
}));

const defaultMarketing = {
  enabled: false,
  frequency: "weekly",
  revision: 0,
  generation: null,
  disclosureVersion: "one-email-updates-v1",
  consentAt: null,
  chosenAt: null,
};

const defaultLifecycle = {
  enabled: false,
  actionRemindersEnabled: false,
  nudgesAndGuidesEnabled: false,
  quietHoursEnabled: false,
  timeZone: null,
  mutedSubagents: [],
  revision: 0,
  generation: null,
  deliveryBlocked: false,
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function setBrowserNotificationPermission(permission: NotificationPermission) {
  const requestPermission = vi.fn(async () => "granted" as const);
  Object.defineProperty(window, "Notification", {
    configurable: true,
    value: { permission, requestPermission },
  });
  return requestPermission;
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  mocks.pathname = "/one";
  mocks.userId = "owner-banner-1";
  mocks.notificationDeliveryDetail = "permission_default";
  resetOneAppNotificationBannerDismissal();
  resetOnePermissionPromptGate();
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner-banner-1");
  mocks.toast.mockReset().mockReturnValue(77);
  mocks.dismiss.mockReset();
  mocks.retryPush.mockReset();
  mocks.token.mockReset().mockResolvedValue("fixture-token");
  mocks.fetch.mockReset().mockImplementation(async (url: string, options?: RequestInit) => {
    if (url.includes("/api/one/lifecycle-email-preferences")) {
      if (options?.method === "PATCH") {
        const parsed = JSON.parse(String(options.body ?? "{}"));
        return jsonResponse({
          ...defaultLifecycle,
          enabled: Boolean(parsed.actionRemindersEnabled || parsed.nudgesAndGuidesEnabled),
          actionRemindersEnabled: Boolean(parsed.actionRemindersEnabled),
          nudgesAndGuidesEnabled: Boolean(parsed.nudgesAndGuidesEnabled),
          quietHoursEnabled: Boolean(parsed.quietHoursEnabled),
          timeZone: parsed.timeZone ?? null,
          revision: (parsed.expectedRevision ?? 0) + 1,
        });
      }
      return jsonResponse(defaultLifecycle);
    }
    return jsonResponse(defaultMarketing);
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  Reflect.deleteProperty(window, "Notification");
  resetOneAppNotificationBannerDismissal();
  resetOnePermissionPromptGate();
  publishValidatedAuthSessionOwner(null);
});

describe("EmailOptInBanner (one-time Apple/Muse centered permission modal)", () => {
  it("renders the email sheet and persists Keep push only off on the server without turning any email on", async () => {
    const { container } = render(<EmailOptInBanner />);

    const dialog = await screen.findByTestId("one-email-optin-banner");
    expect(dialog).toBeInTheDocument();
    // Portaled via Radix AlertDialog outside the Dashboard DOM (zero inline card/banner on Dashboard)
    expect(container.contains(dialog)).toBe(false);
    expect(document.body.contains(dialog)).toBe(true);
    expect(screen.queryByTestId("one-email-optin-overlay")).toBeNull();
    expect(screen.getByRole("heading", { name: "Optional email backup" })).toBeVisible();
    const choices = screen.getAllByRole("switch");
    expect(choices).toHaveLength(3);
    for (const choice of choices) expect(choice).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("button", { name: "Keep push only" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save choices" })).toBeInTheDocument();

    // Clicking Keep push only closes the dialog immediately and persists explicit opt-out on the server
    // (revision 0 -> 1, all flags false) quietly in the background (no toast).
    fireEvent.click(screen.getByRole("button", { name: "Keep push only" }));
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();

    let patchCall: [string, RequestInit] | undefined;
    await waitFor(() => {
      patchCall = mocks.fetch.mock.calls.find(
        ([url, options]) =>
          url === "/api/one/lifecycle-email-preferences" && options?.method === "PATCH",
      ) as [string, RequestInit] | undefined;
      expect(patchCall).toBeDefined();
    });
    expect(JSON.parse(String(patchCall![1].body))).toMatchObject({
      actionRemindersEnabled: false,
      nudgesAndGuidesEnabled: false,
      quietHoursEnabled: false,
      timeZone: null,
      expectedRevision: 0,
    });
    expect(mocks.toast).not.toHaveBeenCalled();
    const marketingWrites = mocks.fetch.mock.calls.filter(
      ([url, options]) =>
        !url.includes("/api/one/lifecycle-email-preferences") && options?.method !== "GET",
    );
    expect(marketingWrites).toHaveLength(0);
    await waitFor(() => {
      expect(window.localStorage.getItem("one.email_optin_banner.dismissed.v1:owner-banner-1")).toBe(
        "1",
      );
    });
  });

  it("closes immediately on Keep push only before a slow server save resolves, then persists in the background", async () => {
    let resolvePatch!: (value: Response) => void;
    mocks.fetch.mockImplementation((url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH") {
        return new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        });
      }
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return Promise.resolve(jsonResponse(defaultLifecycle));
      }
      return Promise.resolve(jsonResponse(defaultMarketing));
    });

    render(<EmailOptInBanner />);
    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Keep push only" }));

    // Dialog closes immediately while the server PATCH is still pending.
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    await waitFor(() => {
      expect(
        mocks.fetch.mock.calls.some(
          ([url, options]) =>
            url === "/api/one/lifecycle-email-preferences" && options?.method === "PATCH",
        ),
      ).toBe(true);
    });
    expect(window.localStorage.getItem("one.email_optin_banner.dismissed.v1:owner-banner-1")).toBeNull();

    await act(async () => {
      resolvePatch(jsonResponse({ ...defaultLifecycle, revision: 1 }));
    });
    await waitFor(() => {
      expect(window.localStorage.getItem("one.email_optin_banner.dismissed.v1:owner-banner-1")).toBe(
        "1",
      );
    });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("finishes persisting Keep push only in the background even if the user immediately navigates away", async () => {
    let resolvePatch!: (value: Response) => void;
    mocks.fetch.mockImplementation((url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH") {
        return new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        });
      }
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return Promise.resolve(jsonResponse(defaultLifecycle));
      }
      return Promise.resolve(jsonResponse(defaultMarketing));
    });

    const view = render(<EmailOptInBanner />);
    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Keep push only" }));
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();

    await waitFor(() => {
      expect(resolvePatch).toBeDefined();
    });

    // Navigate away immediately (unmounting EmailOffer while PATCH is in flight).
    mocks.pathname = "/one/location";
    view.rerender(<EmailOptInBanner />);

    await act(async () => {
      resolvePatch(jsonResponse({ ...defaultLifecycle, revision: 1 }));
    });
    await waitFor(() => {
      expect(window.localStorage.getItem("one.email_optin_banner.dismissed.v1:owner-banner-1")).toBe(
        "1",
      );
    });
  });

  it("never returns after Keep push only, sign out (clearing browser storage), and fresh sign in", async () => {
    let serverLifecycle = { ...defaultLifecycle };
    mocks.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        if (options?.method === "PATCH") {
          const parsed = JSON.parse(String(options.body ?? "{}"));
          serverLifecycle = {
            ...serverLifecycle,
            enabled: Boolean(parsed.actionRemindersEnabled || parsed.nudgesAndGuidesEnabled),
            actionRemindersEnabled: Boolean(parsed.actionRemindersEnabled),
            nudgesAndGuidesEnabled: Boolean(parsed.nudgesAndGuidesEnabled),
            quietHoursEnabled: Boolean(parsed.quietHoursEnabled),
            timeZone: parsed.timeZone ?? null,
            revision: serverLifecycle.revision + 1,
          };
          return jsonResponse(serverLifecycle);
        }
        return jsonResponse(serverLifecycle);
      }
      return jsonResponse(defaultMarketing);
    });

    const firstSession = render(<EmailOptInBanner />);
    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Keep push only" }));
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    await waitFor(() => {
      expect(serverLifecycle.revision).toBe(1);
    });
    expect(serverLifecycle.enabled).toBe(false);
    expect(serverLifecycle.actionRemindersEnabled).toBe(false);
    expect(serverLifecycle.nudgesAndGuidesEnabled).toBe(false);

    // Simulate sign-out (app/logout/page.tsx wipes localStorage & sessionStorage and clears owner).
    firstSession.unmount();
    window.localStorage.clear();
    window.sessionStorage.clear();
    mocks.userId = null;
    publishValidatedAuthSessionOwner(null);

    // Simulate fresh sign-in on a clean browser / second device.
    mocks.userId = "owner-banner-1";
    publishValidatedAuthSessionOwner("owner-banner-1");
    mocks.fetch.mockClear();

    render(<EmailOptInBanner />);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
  });

  it("opens only one dialog when email reads finish before the 350ms notification permission prompt", async () => {
    vi.useFakeTimers();
    setBrowserNotificationPermission("default");

    render(
      <>
        <OneNotificationPermissionDialog pathname="/one" />
        <EmailOptInBanner />
      </>,
    );

    // Email reads resolve well before the 350ms push notification settle timer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByTestId("one-email-optin-banner")).toBeInTheDocument();
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();

    // Advance past 350ms settle delay AND past the 5s retry delay: push dialog must NOT stack.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    const openDialogs = document.querySelectorAll(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
    );
    expect(openDialogs).toHaveLength(1);
    expect(screen.getByTestId("one-email-optin-banner")).toBeInTheDocument();
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();

    // Even after closing the email sheet, Allow notifications? stays suppressed for this visit.
    fireEvent.click(screen.getByRole("button", { name: "Keep push only" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
  });

  it("suppresses the email modal for the rest of the visit when Allow notifications? opens first", async () => {
    vi.useFakeTimers();
    setBrowserNotificationPermission("default");

    let resolveLifecycle!: (value: Response) => void;
    let resolveMarketing!: (value: Response) => void;
    mocks.fetch.mockImplementation((url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return new Promise<Response>((resolve) => {
          resolveLifecycle = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveMarketing = resolve;
      });
    });

    render(
      <>
        <OneNotificationPermissionDialog pathname="/one" />
        <EmailOptInBanner />
      </>,
    );

    // Notification dialog opens first at 350ms while email preference reads are still in flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.getByTestId("one-notification-permission-dialog")).toBeInTheDocument();
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();

    // Email reads finish while notification prompt is open -> must NOT stack.
    await act(async () => {
      resolveLifecycle(jsonResponse(defaultLifecycle));
      resolveMarketing(jsonResponse(defaultMarketing));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByTestId("one-notification-permission-dialog")).toBeInTheDocument();
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();

    // Even after dismissing Allow notifications?, at most one permission prompt opens per visit.
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.queryByTestId("one-notification-permission-dialog")).toBeNull();
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
  });

  it("closes a draft without persisting consent", async () => {
    render(<EmailOptInBanner />);
    await screen.findByTestId("one-email-optin-banner");
    fireEvent.click(screen.getByRole("switch", { name: "Product updates and digests" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    expect(mocks.fetch.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(false);
  });

  it("retries only the failed choice when reminders succeeded before product updates failed", async () => {
    render(<EmailOptInBanner />);
    const save = await screen.findByRole("button", { name: "Save choices" });
    fireEvent.click(screen.getByRole("switch", { name: "Action and request reminders" }));
    fireEvent.click(screen.getByRole("switch", { name: "Product updates and digests" }));
    mocks.fetch.mockResolvedValueOnce(jsonResponse({
      ...defaultLifecycle, enabled: true, actionRemindersEnabled: true, revision: 1,
    })).mockResolvedValueOnce(jsonResponse({ detail: "Backend unavailable" }, 503));
    fireEvent.click(save);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep push only" })).toBeDisabled();
    expect(window.localStorage.getItem("one.email_optin_banner.dismissed.v1:owner-banner-1")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Refresh choices" }));
    const retry = await screen.findByRole("button", { name: "Save choices" });
    mocks.fetch.mockResolvedValueOnce(jsonResponse({ ...defaultMarketing, enabled: true, revision: 1 }));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId("one-email-optin-banner")).toBeNull());
    const writes = mocks.fetch.mock.calls.map(([, options]) => options?.method).filter(method => method !== "GET");
    expect(writes).toEqual(["PATCH", "PUT", "PUT"]);
  });

  it("opts into action reminders only on explicit Allow tap and closes cleanly", async () => {
    render(<EmailOptInBanner />);

    const allowBtn = await screen.findByRole("button", { name: "Save choices" });
    expect(allowBtn).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: "Action and request reminders" }));
    expect(allowBtn).toBeEnabled();

    mocks.fetch.mockResolvedValueOnce(
      jsonResponse({
        ...defaultLifecycle,
        enabled: true,
        actionRemindersEnabled: true,
        nudgesAndGuidesEnabled: false,
        revision: 1,
      }),
    );

    fireEvent.click(allowBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    });

    const patchCall = mocks.fetch.mock.calls.find(
      ([url, options]) => url === "/api/one/lifecycle-email-preferences" && options.method === "PATCH",
    );
    expect(patchCall).toBeDefined();
    expect(JSON.parse(patchCall![1].body)).toMatchObject({
      actionRemindersEnabled: true,
      nudgesAndGuidesEnabled: false,
      quietHoursEnabled: false,
      timeZone: null,
      expectedRevision: 0,
    });
    // Strict opt-in: Allow never silently turns on marketing digests
    const marketingWrites = mocks.fetch.mock.calls.filter(
      ([url, options]) =>
        !url.includes("/api/one/lifecycle-email-preferences") && options.method !== "GET",
    );
    expect(marketingWrites).toHaveLength(0);
  });

  it("defers opening while an unrelated modal dialog (e.g. vault unlock) is open, then opens once it closes", async () => {
    const unrelatedDialog = document.createElement("div");
    unrelatedDialog.setAttribute("role", "dialog");
    unrelatedDialog.setAttribute("data-state", "open");
    unrelatedDialog.setAttribute("data-testid", "vault-unlock-dialog");
    document.body.appendChild(unrelatedDialog);

    try {
      render(<EmailOptInBanner />);
      await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
      expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();

      unrelatedDialog.remove();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
      });
      expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();
    } finally {
      unrelatedDialog.remove();
    }
  });

  it("resets submission and error state cleanly when the active owner changes", async () => {
    const view = render(<EmailOptInBanner />);

    const allowBtn = await screen.findByRole("button", { name: "Save choices" });
    expect(allowBtn).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: "Action and request reminders" }));
    mocks.fetch.mockResolvedValueOnce(jsonResponse({ detail: "Backend unavailable" }, 503));
    fireEvent.click(allowBtn);
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    mocks.userId = "owner-banner-2";
    publishValidatedAuthSessionOwner("owner-banner-2");
    view.rerender(<EmailOptInBanner />);

    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Save choices" })).toBeDisabled();
  });

  it("stays hidden when user already made an explicit email choice or is on Account settings", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return jsonResponse({ ...defaultLifecycle, revision: 1 });
      }
      return jsonResponse(defaultMarketing);
    });
    render(<EmailOptInBanner />);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();

    cleanup();
    mocks.pathname = "/one/profile/account";
    mocks.fetch.mockClear();
    render(<EmailOptInBanner />);
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  const liveShare = (minutesLeft: number) =>
    saveLiveShareEntries("owner-banner-1", [
      {
        grantId: "grant-1",
        recipientUserId: "friend-1",
        shareKind: "share",
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + minutesLeft * 60_000).toISOString(),
      },
    ]);

  it("unmounts its dialog immediately when the retained Dashboard tab goes inactive", async () => {
    const { rerender } = render(
      <RetainedTabActiveProvider active={true}>
        <EmailOptInBanner />
      </RetainedTabActiveProvider>,
    );
    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();

    rerender(
      <RetainedTabActiveProvider active={false}>
        <EmailOptInBanner />
      </RetainedTabActiveProvider>,
    );
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
  });

  it.each([
    "/consents",
    "/one/consent",
    "/one/consents",
    "/one/pkm",
    "/one/files",
    "/one/feed",
    "/one/calendar",
    "/one/location",
    "/one/location/",
    "/one/location/map",
    "/one/location/check-in",
  ])(
    "stays off %s, away from the Dashboard, and reads no preferences there",
    async (pathname) => {
      mocks.pathname = pathname;
      render(<EmailOptInBanner />);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    },
  );

  it("stays hidden everywhere in One while a live location share is running", async () => {
    liveShare(28);
    render(<EmailOptInBanner />);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
  });

  it("can be offered again after the share has ended", async () => {
    liveShare(-1);
    render(<EmailOptInBanner />);
    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();
  });

  it("goes away when the person opens Location, without counting as a choice", async () => {
    const view = render(<EmailOptInBanner />);
    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();
    mocks.pathname = "/one/location";
    view.rerender(<EmailOptInBanner />);
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    expect(window.localStorage.getItem("one.email_optin_banner.dismissed.v1:owner-banner-1")).toBeNull();
    expect(mocks.fetch.mock.calls.every(([, options]) => options?.method === "GET")).toBe(true);
  });

  it("uses simple everyday words without internal jargon", async () => {
    render(<EmailOptInBanner />);
    const dialog = await screen.findByTestId("one-email-optin-banner");
    expect(dialog.textContent).not.toMatch(/workflow|nudge|post-visit/i);
  });

  it("stays open with an alert and does not dismiss when saving Allow fails", async () => {
    render(<EmailOptInBanner />);

    const allowBtn = await screen.findByRole("button", { name: "Save choices" });
    expect(allowBtn).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: "Action and request reminders" }));
    mocks.fetch.mockResolvedValueOnce(jsonResponse({ detail: "Backend unavailable" }, 503));
    fireEvent.click(allowBtn);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByTestId("one-email-optin-banner")).toBeInTheDocument();
    expect(window.localStorage.getItem("one.email_optin_banner.dismissed.v1:owner-banner-1")).toBeNull();
  });

  it("hides immediately when reminder preferences are saved from the Your account sheet", async () => {
    function DashboardWithAccountSheet() {
      const lifecycle = useLifecycleEmailPreference("owner-banner-1");
      return (
        <>
          <EmailOptInBanner />
          <div data-testid="account-sheet">
            <LifecycleEmailPreferencePanel model={lifecycle} />
          </div>
        </>
      );
    }

    render(<DashboardWithAccountSheet />);
    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();

    const accountSheet = screen.getByTestId("account-sheet");
    const switches = accountSheet.querySelectorAll('[role="switch"]');
    fireEvent.click(switches[0]!);

    mocks.fetch.mockResolvedValueOnce(
      jsonResponse({
        ...defaultLifecycle,
        enabled: true,
        actionRemindersEnabled: true,
        revision: 1,
      }),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Save reminder preferences", hidden: true }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    });
  });

  it("hides immediately when product updates are saved from the Your account sheet", async () => {
    function DashboardWithMarketingSheet() {
      const marketing = useMarketingPreference("owner-banner-1", "account");
      return (
        <>
          <EmailOptInBanner />
          <div data-testid="account-sheet">
            <MarketingPreferencePanel model={marketing} title={PRODUCT_UPDATES_TITLE} />
          </div>
        </>
      );
    }

    render(<DashboardWithMarketingSheet />);
    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();

    const accountSheet = screen.getByTestId("account-sheet");
    const switches = accountSheet.querySelectorAll('[role="switch"]');
    fireEvent.click(switches[0]!);

    mocks.fetch.mockResolvedValueOnce(
      jsonResponse({
        ...defaultMarketing,
        enabled: true,
        frequency: "weekly",
        revision: 1,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Save email preference", hidden: true }));
    await waitFor(() => {
      expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    });
  });

  it("hides immediately when saved through the unified single-switch Account email panel", async () => {
    function DashboardWithUnifiedAccountPanel() {
      const marketing = useMarketingPreference("owner-banner-1", "account");
      const lifecycle = useLifecycleEmailPreference("owner-banner-1");
      return (
        <>
          <EmailOptInBanner />
          <div data-testid="unified-account-sheet">
            <UnifiedEmailPreferencesPanel marketing={marketing} lifecycle={lifecycle} />
          </div>
        </>
      );
    }

    render(<DashboardWithUnifiedAccountPanel />);
    expect(await screen.findByTestId("one-email-optin-banner")).toBeInTheDocument();

    const masterSwitch = await screen.findByRole("switch", {
      name: EMAIL_MASTER_TITLE,
      hidden: true,
    });
    fireEvent.click(masterSwitch);

    mocks.fetch.mockResolvedValueOnce(
      jsonResponse({
        ...defaultLifecycle,
        enabled: true,
        actionRemindersEnabled: true,
        revision: 1,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Save email preferences", hidden: true }));
    await waitFor(() => {
      expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    });
  });
});
