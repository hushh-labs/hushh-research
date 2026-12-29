import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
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
import { saveLiveShareEntries } from "@/lib/one-location/live-share-session";

const mocks = vi.hoisted(() => ({
  token: vi.fn(),
  fetch: vi.fn(),
  toast: vi.fn(),
  dismiss: vi.fn(),
  pathname: "/one",
  userId: "owner-banner-1",
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: mocks.userId ? { uid: mocks.userId } : null,
    userId: mocks.userId,
    loading: false,
    sessionVerificationRequired: false,
  }),
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getFirebaseIdTokenForOwner: mocks.token, apiFetch: mocks.fetch },
}));
vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return { ...actual, Capacitor: { ...actual.Capacitor, isNativePlatform: () => false } };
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

beforeEach(() => {
  window.localStorage.clear();
  mocks.pathname = "/one";
  mocks.userId = "owner-banner-1";
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner-banner-1");
  mocks.toast.mockReset().mockReturnValue(77);
  mocks.dismiss.mockReset();
  mocks.token.mockReset().mockResolvedValue("fixture-token");
  mocks.fetch.mockReset().mockImplementation(async (url: string) => {
    if (url.includes("/api/one/lifecycle-email-preferences")) {
      return jsonResponse(defaultLifecycle);
    }
    return jsonResponse(defaultMarketing);
  });
});

afterEach(() => {
  cleanup();
  publishValidatedAuthSessionOwner(null);
});

describe("EmailOptInBanner (Option 1 floating top-center 2-line frosted glass card)", () => {
  it("renders benefit-led 2-line copy without h2 or weak optional phrasing and dismisses on X with ZERO write requests", async () => {
    render(<EmailOptInBanner />);

    const banner = await screen.findByTestId("one-email-optin-banner");
    expect(banner).toBeInTheDocument();
    expect(
      screen.getByText("Never miss urgent requests or expiring shares"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Get instant email alerts for pending requests & invites — turn off anytime.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Email alerts for requests & invites — turn off anytime."),
    ).toBeInTheDocument();
    expect(banner.textContent).not.toMatch(/optional|backup/i);
    // Never render a bare <h2> (globals.css locks bare h2 to title2 !important)
    expect(banner.querySelector("h2")).toBeNull();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Options" })).toHaveAttribute(
      "href",
      "/one/profile/account#email-updates",
    );

    // Clicking dismiss closes the overlay with ZERO write requests
    fireEvent.click(screen.getByRole("button", { name: "Dismiss email alerts prompt" }));
    expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    expect(mocks.fetch.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);
  });

  it.each(["finish", "lock", "owner", "route"])("releases input on dismissal and retires the email offer on %s", async end => {
    const view = render(<EmailOptInBanner />);
    const overlay = await screen.findByTestId("one-email-optin-overlay");
    const exit = { cancel: vi.fn(), currentTime: 20, onfinish: () => {} };
    const animate = vi.fn(() => exit);
    Object.defineProperty(overlay, "animate", { value: animate });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss email alerts prompt" }));
    expect(animate).toHaveBeenCalledOnce();
    expect(overlay).toHaveAttribute("inert");
    expect(screen.getByTestId("one-email-optin-banner")).toHaveClass("pointer-events-none");
    expect(window.localStorage.getItem("one.email_optin_banner.dismissed.v1:owner-banner-1")).toBe("1");
    if (end === "lock") act(() => advanceVaultSessionEpoch());
    if (end === "owner" || end === "route") {
      if (end === "owner") mocks.userId = "owner-banner-2";
      else mocks.pathname = "/one/location";
      view.rerender(<EmailOptInBanner />);
    }
    if (end !== "finish") {
      expect(overlay).not.toBeInTheDocument();
      expect(exit.cancel).toHaveBeenCalledOnce();
    }
    act(() => exit.onfinish());
    expect(overlay).not.toBeInTheDocument();
    expect(window.localStorage.getItem("one.email_optin_banner.dismissed.v1:owner-banner-2")).toBeNull();
    expect(mocks.fetch.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);
  });

  it("opts into action reminders only on explicit Turn on tap and dismisses cleanly", async () => {
    render(<EmailOptInBanner />);

    const allowBtn = await screen.findByRole("button", { name: "Turn on email alerts" });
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
    // Strict opt-in: Allow emails never silently turns on marketing digests
    const marketingWrites = mocks.fetch.mock.calls.filter(
      ([url, options]) =>
        !url.includes("/api/one/lifecycle-email-preferences") && options.method !== "GET",
    );
    expect(marketingWrites).toHaveLength(0);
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

  it("portals as a fixed top-center floating overlay outside the Dashboard container without blocking page clicks", async () => {
    const { container } = render(<EmailOptInBanner />);
    const overlay = await screen.findByTestId("one-email-optin-overlay");
    const banner = await screen.findByTestId("one-email-optin-banner");
    // Portaled to document.body outside the Dashboard page div so it never pushes cards down
    expect(container.contains(overlay)).toBe(false);
    expect(document.body.contains(overlay)).toBe(true);
    expect(overlay.className).toContain("fixed");
    expect(overlay.className).toContain("pointer-events-none");
    expect(banner.className).toContain("pointer-events-auto");
  });

  it("floats 8px below the measured top app shell so it never overlaps the Online badge or Avatar", async () => {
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
    document.body.appendChild(topShell);

    try {
      render(<EmailOptInBanner />);
      const overlay = await screen.findByTestId("one-email-optin-overlay");
      expect(overlay.style.top).toBe("68px");
    } finally {
      topShell.remove();
    }
  });

  it("unmounts its floating portal immediately when the retained Dashboard tab goes inactive", async () => {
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
  });

  it("uses simple everyday words without internal jargon", async () => {
    render(<EmailOptInBanner />);
    const banner = await screen.findByTestId("one-email-optin-banner");
    expect(banner.textContent).not.toMatch(/workflow|nudge|post-visit/i);
  });

  it("stays open with an alert and does not dismiss when saving fails", async () => {
    render(<EmailOptInBanner />);

    const allowBtn = await screen.findByRole("button", { name: "Turn on email alerts" });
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

    fireEvent.click(screen.getByRole("button", { name: "Save reminder preferences" }));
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

    fireEvent.click(screen.getByRole("button", { name: "Save email preference" }));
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

    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    fireEvent.click(masterSwitch);

    mocks.fetch.mockResolvedValueOnce(
      jsonResponse({
        ...defaultLifecycle,
        enabled: true,
        actionRemindersEnabled: true,
        revision: 1,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await waitFor(() => {
      expect(screen.queryByTestId("one-email-optin-banner")).toBeNull();
    });
  });
});
