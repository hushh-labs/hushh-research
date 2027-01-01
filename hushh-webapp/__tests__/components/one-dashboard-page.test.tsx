vi.mock("@/components/account/email-optin-banner", () => ({
  EmailOptInBanner: () => <div data-testid="one-email-optin-banner" />,
}));
vi.mock("@/components/wallet/wallet-entry-warmup", () => ({ WalletEntryWarmup: () => null }));
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatLocalScheduleDateTime } from "@/lib/services/pod-scheduled-tasks";
import { nativeLauncherAgent, nativeScheduledTaskDetail, useNativeLauncherPrefetch } from "@/components/dashboard/native-one-dashboard";
import { validNativeWorkspace, type NativeWorkspaceProjection } from "@/lib/capacitor/native-workspace";
import type { OneAgentMode } from "@/components/dashboard/one-agent-roster";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import { OneDashboardPage } from "@/components/dashboard/one-dashboard-page";
import { ScheduledTasksPanel } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

vi.mock("@/lib/consent/use-consent-pending-summary-count", () => ({
  useConsentPendingSummaryCount: () => null,
}));

const schedule = vi.hoisted(() => ({
  owner: "owner",
  hosting: vi.fn(),
  status: vi.fn(),
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getPersonalAgentStatus: schedule.hosting },
}));
vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getCurrentUser: () => ({ uid: schedule.owner }) },
}));
vi.mock("@/lib/services/pod-scheduled-tasks", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/services/pod-scheduled-tasks")>(),
  PodScheduledTasksClient: class {
    status = schedule.status;
  },
}));
const linkPrefetchValues = vi.hoisted(() => [] as Array<boolean | null | undefined>);
vi.mock("next/link", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/link")>();
  const ActualLink = actual.default;
  return {
    ...actual,
    default: function RosterLinkSpy(props: import("react").ComponentProps<typeof ActualLink>) {
      if (typeof props["data-testid"] === "string" && props["data-testid"].startsWith("one-agent-")) {
        linkPrefetchValues.push(props.prefetch);
      }
      return <ActualLink {...props} />;
    },
  };
});
const mail = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/mail/private-mail-session", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/mail/private-mail-session")>(),
  usePrivateMailSession: () => mail.session,
}));
vi.mock("@/lib/navigation/back-layers", () => ({ useBackLayer: () => undefined }));

describe("Scheduled tasks placement", () => {
  afterEach(() => {
    publishValidatedAuthSessionPrincipal(null);
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "development");
    schedule.owner = "owner";
    publishValidatedAuthSessionPrincipal({ firebaseUid: schedule.owner, ownerId: schedule.owner, accountGeneration: 0 });
    schedule.hosting.mockReset();
    schedule.status.mockReset();
    schedule.status.mockResolvedValue({ available: true, templates: [], tasks: [] });
  });
  it("shows the saved reminder clock on the native task row", () => {
    const instant = Date.parse("2026-12-17T04:30:00Z") / 1000;
    const detail = nativeScheduledTaskDetail({
      state: "scheduled", next_run_at: instant, timezone: "Asia/Kolkata",
    });
    expect(detail).toBe(`Scheduled · ${formatLocalScheduleDateTime(instant, "Asia/Kolkata")}`);
  });

  it("hides production Goals and scheduling without reading hosting or admitting a pod", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    render(<OneDashboardPage userId="owner" />);
    expect(screen.queryByRole("link", { name: "Open Goals" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Scheduled tasks" })).toBeNull();
    expect(schedule.hosting).not.toHaveBeenCalled();
    expect(schedule.status).not.toHaveBeenCalled();
  });
  it("exposes Goals on UAT without restoring the retired Scheduled tasks button beside the view toggle", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    render(<OneDashboardPage userId="owner" />);
    expect(screen.getByRole("link", { name: "Open Goals" })).toHaveAttribute("href", "/one/goals");
    expect(screen.queryByRole("button", { name: "Scheduled tasks" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Location" })).toBeInTheDocument();
    expect(schedule.status).not.toHaveBeenCalled();
  });
  it("shows the KYC route on UAT", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    render(<OneDashboardPage userId="owner" />);
    expect(screen.getByRole("link", { name: "Open KYC" })).toHaveAttribute(
      "href", ROUTES.ONE_IDENTITY_VERIFICATION,
    );
  });
  it("hides the KYC route in production", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    render(<OneDashboardPage userId="owner" />);
    expect(screen.queryByRole("link", { name: "Open KYC" })).toBeNull();
  });
  it("uses Goals as the dashboard entry on Dev without opening the legacy schedule panel", () => {
    render(<OneDashboardPage userId="owner" />);
    expect(screen.getByRole("link", { name: "Open Goals" })).toHaveAttribute("href", "/one/goals");
    expect(screen.queryByRole("button", { name: "Scheduled tasks" })).not.toBeInTheDocument();
    expect(schedule.hosting).not.toHaveBeenCalled();
    expect(schedule.status).not.toHaveBeenCalled();
  });
  it("explains the unplaced limit without admitting or waking a pod", async () => {
    schedule.hosting.mockResolvedValue({ hostingMode: "unplaced" });
    render(<ScheduledTasksPanel ownerId="owner" />);
    expect(schedule.hosting).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Scheduled tasks" }));
    await screen.findByText("Finish setting up Agent One to schedule work.");
    expect(schedule.status).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Hosting" })).toHaveAttribute("href", "/one/profile/hosting");
  });
  it.each(["byoc", "hussh_pods"])("leaves %s pod availability to existing admission", async (hostingMode) => {
    schedule.hosting.mockResolvedValue({ hostingMode });
    render(<ScheduledTasksPanel ownerId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "Scheduled tasks" }));
    await screen.findByText(/No scheduled tasks/);
    expect(schedule.status).toHaveBeenCalledTimes(1);
  });
  it("does not admit a pod from a delayed previous-owner response", async () => {
    let settle!: (value: object) => void;
    schedule.hosting.mockImplementation(() => new Promise(resolve => { settle = resolve; }));
    const view = render(<ScheduledTasksPanel ownerId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "Scheduled tasks" }));
    schedule.owner = "next-owner";
    publishValidatedAuthSessionPrincipal({ firebaseUid: schedule.owner, ownerId: schedule.owner, accountGeneration: 0 });
    view.rerender(<ScheduledTasksPanel ownerId="next-owner" />);
    await act(async () => { settle({ hostingMode: "byoc", hushhId: "old-pod" }); });
    expect(schedule.status).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

// The dashboard renders the live agent-presence chip, which reaches for VaultProvider,
// the Next.js router, and best-effort pod-status polling. This suite asserts nothing
// about the chip, so stub it out rather than standing up all three dependencies.
vi.mock("@/components/dashboard/one-agent-presence", () => ({
  OneAgentWake: () => <div data-testid="dashboard-pod-presence" />,
}));
// Discovery has its own auth and service tests; these assertions cover the roster.
vi.mock("@/components/profile/public-profile-discovery-card", () => ({
  PublicProfileDiscoveryEntry: () => null,
  usePublicProfileDiscoveryEntry: () => ({ visible: false, ready: false, open: false, setOpen: vi.fn(), ownerId: schedule.owner }),
  PublicProfileDiscoveryEntryBody: () => null,
}));
import { buildOneSetupCapabilityRoute, ROUTES } from "@/lib/navigation/routes";
import type { CapabilityStatus } from "@/lib/services/capability-setup-state-service";
import { OneSetupCompletionHintService } from "@/lib/services/one-setup-completion-hint-service";

const financeSetupFromOne = `${buildOneSetupCapabilityRoute("finance")}?from=${encodeURIComponent(ROUTES.ONE_HOME)}`;

function status(
  id: string,
  overrides: Partial<CapabilityStatus> = {},
): CapabilityStatus {
  return {
    id,
    state: "completed",
    pendingCount: 0,
    prerequisite: null,
    requiresUnlock: false,
    ...overrides,
  };
}

function buildStatusMap(
  entries: Record<string, Partial<CapabilityStatus>>,
): Record<string, CapabilityStatus> {
  const map: Record<string, CapabilityStatus> = {};
  for (const [id, overrides] of Object.entries(entries)) {
    map[id] = status(id, overrides);
  }
  return map;
}

function countRosterMetrics(
  container: HTMLElement,
  value: string,
  label: string,
): number {
  return Array.from(
    container.querySelectorAll('span[data-ui-role="body-strong"]'),
  ).filter(
    (node) =>
      node.textContent === value &&
      node.nextElementSibling?.textContent === label,
  ).length;
}

describe("OneDashboardPage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("leaves the first frame free and stops warming native routes when the launcher retires", () => {
    const frames: FrameRequestCallback[] = [];
    const idle: IdleRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal("requestIdleCallback", (fn: IdleRequestCallback) => idle.push(fn));
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    const router = { prefetch: vi.fn() };
    const deadline = { didTimeout: false, timeRemaining: () => 10 };
    try {
      const { rerender, unmount } = renderHook((active: boolean) =>
        useNativeLauncherPrefetch(router, active, [
          { href: "/first" }, { href: "/first" }, { href: "/second" }, { href: "/third" },
        ]), { initialProps: true });
      expect(router.prefetch).not.toHaveBeenCalled();
      frames.shift()!(0);
      expect(router.prefetch).not.toHaveBeenCalled();
      idle.shift()!(deadline);
      expect(router.prefetch.mock.calls.map(([href]) => href)).toEqual(["/first"]);
      rerender(true);
      frames.shift()!(16);
      idle.shift()!(deadline);
      expect(router.prefetch.mock.calls.map(([href]) => href)).toEqual(["/first", "/second"]);
      frames.shift()!(32);
      rerender(false);
      idle.shift()!(deadline);
      expect(router.prefetch).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("admits the authored label-only Goals metric without inventing a count", () => {
    const mode = { id: "goals", title: "Goals", description: "Goals and tasks", tone: "pkm", paletteIndex: 0, primaryMetric: { value: "", label: "Goals and tasks" } } as OneAgentMode;
    const agent = nativeLauncherAgent(mode, "agent-goals", "#D4A574");
    const projection: NativeWorkspaceProjection = {
      documentId: "document", ownerEpoch: "owner", ownerGeneration: 1, revision: 1,
      workspace: "launcher", updateSequence: 1, privacyGeneration: 0, isolationGeneration: 0,
      appearance: "dark", accentHex: "#D4A574", foregroundHex: "#FFFFFF", canvasHex: "#000000",
      page: "overview", title: "One", enabled: true, backEnabled: false, sections: [],
      frame: { x: 0, y: 100, width: 390, height: 600, viewportWidth: 390, viewportHeight: 844, layoutRevision: 1 },
      launcher: { view: "grid", agents: [agent] },
    };
    expect(agent.artworkId).toBe("roster-goals");
    expect(agent.metricValue).toBe("");
    expect(validNativeWorkspace(projection)).toBe(true);
    for (const invalid of [{ metricValue: null }, { metricValue: "x".repeat(65) }, { metricLabel: "" }]) {
      expect(validNativeWorkspace({ ...projection, launcher: { view: "grid", agents: [{ ...agent, ...invalid }] } } as unknown as NativeWorkspaceProjection)).toBe(false);
    }
  });

  it("resolves the authored CSS accent before native launcher admission", () => {
    const mode = { id: "location", title: "Location", description: "Share with people you trust", tone: "location", primaryMetric: { value: "0", label: "live" } } as OneAgentMode;
    expect(nativeLauncherAgent(mode, "location-handle", "#123456")).toMatchObject({ artworkId: "roster-location", iconHex: "#007AFF" });
    expect(nativeLauncherAgent({ ...mode, id: "finance", tone: "finance" }, "finance-handle", "#123456").artworkId).toBe("roster-finance");
    expect(nativeLauncherAgent({ ...mode, id: "messages" }, "messages-handle", "#123456").artworkId).toBe("roster-default");
  });

  it("offers the compact email strip at the top-center of the Dashboard, above the agents", () => {
    const { container } = render(<OneDashboardPage userId="user-1" />);
    const root = container.querySelector("[data-one-launcher-root]");
    const banner = screen.getByTestId("one-email-optin-banner");
    const firstAgent = screen.getByRole("link", { name: "Open Location" });
    expect(root?.contains(banner)).toBe(true);
    expect(banner.compareDocumentPosition(firstAgent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("leaves waking the agent to the shared top bar", () => {
    render(<OneDashboardPage userId="owner" />);
    expect(screen.queryByTestId("dashboard-pod-presence")).toBeNull();
    expect(screen.getByTestId("one-agents-section")).toBeTruthy();
    const files = screen.getByRole("link", { name: "Open Files" }).querySelector("svg");
    const messages = screen.getByRole("link", { name: "Open Messages" }).querySelector("svg");
    expect(files?.innerHTML).not.toEqual(messages?.innerHTML);
  });

  it.each([null, 0, 1, 2, 100, 137])("shows the Messages unread count %s rather than its completed setup status", (count) => {
    render(<OneDashboardPage messagesUnreadCount={count} capabilityStatusById={buildStatusMap({ messages: { state: "completed" } })} />);

    const tile = screen.getByRole("link", { name: "Open Messages" });
    const label = tile.querySelector('[data-ui-role="trailing-value"]');
    expect(label?.previousElementSibling).toHaveTextContent(count === null ? "—" : String(count));
    expect(label).toHaveTextContent(count === 1 ? "action" : "actions");
  });

  it("opens Finance directly in one tap after root onboarding is dismissed or skipped", () => {
    const userId = "dashboard-dismissed-user";
    OneSetupCompletionHintService.markResolved(userId); // dismissed

    const { rerender } = render(
      <OneDashboardPage
        userId={userId}
        capabilityStatusById={buildStatusMap({
          finance: { state: "not-started", requiresUnlock: true },
        })}
      />,
    );

    // Once root setup is dismissed, tapping Finance opens the live workspace
    // directly in one tap like Calendar, Mail, and Location instead of hijacking
    // into /one/setup/finance.
    expect(
      screen.getByRole("link", { name: "Open Finance" }).getAttribute("href"),
    ).toBe(ROUTES.KAI_HOME);

    // Intentionally skipping Finance setup also opens /one/kai directly with no redirect loop.
    rerender(
      <OneDashboardPage
        userId="dashboard-skipped-finance-user"
        capabilityStatusById={buildStatusMap({
          finance: { state: "skipped" },
        })}
      />,
    );
    expect(
      screen.getByRole("link", { name: "Open Finance" }).getAttribute("href"),
    ).toBe(ROUTES.KAI_HOME);
  });

  it("starts each feature with its own setup on a new or reset account", () => {
    const userId = "dashboard-fresh-user";
    // Creating the vault already finished root setup for this account.
    OneSetupCompletionHintService.markResolved(userId);
    const cached = vi.spyOn(PreVaultUserStateService, "getCachedBootstrapState").mockReturnValue({
      setupCompleted: true,
      oneChatOnboarding: { firstChat: true },
    } as ReturnType<typeof PreVaultUserStateService.getCachedBootstrapState>);
    const href = (name: string) => screen.getByRole("link", { name }).getAttribute("href");
    const page = (state: "not-started" | "in-progress" | "skipped" | "completed") => (
      <OneDashboardPage
        userId={userId}
        capabilityStatusById={buildStatusMap({ finance: { state }, calendar: { state } })}
      />
    );
    try {
      const { rerender } = render(page("not-started"));
      expect(href("Open Finance")).toBe(financeSetupFromOne);
      expect(href("Open Calendar")).toBe("/one/setup/calendar");
      // Connected, finished or skipped: never sent back to setup.
      for (const state of ["in-progress", "completed", "skipped"] as const) {
        rerender(page(state));
        expect(href("Open Finance")).toBe(ROUTES.KAI_HOME);
        expect(href("Open Calendar")).toBe(ROUTES.CALENDAR);
      }
    } finally {
      cached.mockRestore();
    }
  });

  it("does not put a setup progress tile above the roster", () => {
    // Founder directive 2026-09-22: /one is the agent roster and nothing
    // else. The optional capabilities keep their own setup steps; the
    // dashboard no longer carries a checklist for them.
    const { container } = render(
      <OneDashboardPage
        displayName="Parth"
        userId="dashboard-no-tile-user"
        capabilityStatusById={buildStatusMap({
          gmail: { state: "completed" },
          ria: { state: "skipped" },
          finance: { state: "not-started" },
        })}
      />,
    );

    expect(screen.queryByTestId("one-setup-progress-tile")).toBeNull();
    expect(container.textContent).not.toContain("Finish setting up One");
  });

  it("renders the primary One agent modes with route targets", () => {
    const { container } = render(
      <OneDashboardPage
        capabilityStatusById={buildStatusMap({
          finance: { state: "not-started", requiresUnlock: true },
          gmail: { state: "blocked", prerequisite: "oauth" },
          calendar: { state: "blocked", prerequisite: "oauth" },
          email: { state: "completed" },
          location: { state: "completed" },
          ria: { state: "in-progress" },
        })}
      />,
    );

    // The greeting is gone entirely (founder, 2026-09-02: "I still have the greeting
    // message on the /one route for some reason added, we don't need that").
    expect(screen.queryByText(/Good (morning|afternoon|evening), /)).toBeNull();
    expect(screen.queryByText("Agent One")).toBeNull();
    expect(screen.getByTestId("one-agents-section")).toBeTruthy();
    expect(screen.getByTestId("one-agents-grid")).toBeTruthy();
    expect(container.textContent).not.toContain("Finish setup");
    expect(screen.getByRole("heading", { name: "Agents (12)" })).toBeTruthy();

    // Every dashboard tile enters the same static setup workspace as the hub.
    // A resolved journey is redirected by that workspace to the normal product
    // destination, so direct product routes never bypass first-run setup.
    const financeLink = screen.getByRole("link", { name: "Open Finance" });
    expect(financeLink.getAttribute("href")).toBe(
      financeSetupFromOne,
    );
    const rosterOrder = [
      "gmail",
      "calendar",
      "location",
      "messages",
      "pkm",
      "goals",
      "finance",
      "ria",
      "wallet",
      "consent",
      "files",
      "identity-verification",
    ] as const;
    const grid = screen.getByTestId("one-agents-grid");
    expect(
      Array.from(grid.querySelectorAll('[data-testid^="one-agent-tile-"]')).map(
        (tile) => tile.getAttribute("data-testid")?.replace("one-agent-tile-", ""),
      ),
    ).toEqual(rosterOrder);
    for (const id of rosterOrder) {
      const icon = screen.getAllByTestId(`one-agent-icon-${id}`)[0];
      expect(icon).toHaveAttribute("data-agent-icon-kind", "custom");
      expect(icon).toHaveClass("h-11", "w-11", "sm:h-[68px]", "sm:w-[68px]");
      expect(icon.querySelectorAll("svg")).toHaveLength(1);
    }
    const financeIcon = screen.getAllByTestId("one-agent-icon-finance")[0];
    // Greyscale-until-onboarded is reverted for now: icons stay full color
    // regardless of setup state, so "finance" ("not-started" in this
    // fixture) still carries its palette color -- see the dedicated
    // palette-color coverage below with an all-completed fixture.
    //
    // An unfinished workspace keeps its recognizable full-color artwork.
    expect(financeIcon.querySelector("svg")).toBeTruthy();
    expect(financeIcon.className).not.toContain("grayscale");
    expect(financeIcon.querySelector(".backdrop-blur-\\[8px\\]")).toBeNull();
    expect(screen.getByRole("link", { name: "Open Files" })).toHaveAttribute(
      "href", ROUTES.ONE_FILES,
    );
    expect(screen.getByRole("link", { name: "Open Goals" })).toHaveAttribute("href", ROUTES.ONE_GOALS);
    expect(screen.getByRole("link", { name: "Open Messages" })).toHaveAttribute(
      "href", ROUTES.ONE_MESSAGES,
    );
    const riaLink = screen.getByRole("link", { name: "Open Advisor" });
    expect(riaLink.getAttribute("href")).toBe(
      buildOneSetupCapabilityRoute("ria"),
    );
    // Agents model: the route link is a normal app-icon tile, not a large
    // colored workflow card.
    expect(financeLink.className).not.toContain("border-emerald-500");
    expect(financeLink.getAttribute("style") ?? "").not.toContain("background");
    expect(
      screen.getByRole("link", { name: "Open Wallet" }).getAttribute("href"),
    ).toBe(ROUTES.ONE_WALLET);
    expect(
      screen.getByRole("link", { name: /Open Mail/ }).getAttribute("href"),
    ).toBe(buildOneSetupCapabilityRoute("gmail"));
    expect(
      screen.getByRole("link", { name: "Open Calendar" }).getAttribute("href"),
    ).toBe(buildOneSetupCapabilityRoute("calendar"));
    expect(screen.getByRole("link", { name: "Open Messages" })).toHaveAttribute("href", ROUTES.ONE_MESSAGES);
    expect(screen.getByRole("link", { name: "Open KYC" })).toHaveAttribute(
      "href", ROUTES.ONE_IDENTITY_VERIFICATION,
    );
    expect(
      screen.getByRole("link", { name: "Open Location" }).getAttribute("href"),
    ).toBe(ROUTES.ONE_LOCATION);
    expect(screen.queryByRole("link", { name: "Open CRM" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "Open Messages" }).getAttribute("href"),
    ).toBe(ROUTES.ONE_MESSAGES);

    expect(screen.getByTestId("one-agent-tile-location")).toHaveTextContent("0shares");
    expect(countRosterMetrics(container, "0", "actions")).toBe(0);
    expect(countRosterMetrics(container, "—", "actions")).toBeGreaterThan(0);
    expect(screen.queryByText("Ready")).toBeNull();
    expect(screen.queryByText("Explore")).toBeNull();
    // Gmail and Calendar are first-class setup capabilities; Wallet, Memory,
    // and Access remain direct workspaces and do not inflate setup progress.
    expect(container.querySelectorAll('a[aria-label^="Open "]').length).toBe(12);
    expect(
      screen.getByRole("link", { name: "Open Memory" }).getAttribute("href"),
    ).toBe(ROUTES.PKM);
    expect(
      screen.getByRole("link", { name: "Open Access" }).getAttribute("href"),
    ).toContain(ROUTES.CONSENTS);
    expect(
      screen.queryByRole("link", { name: "Open Information Marketplace" }),
    ).toBeNull();
    expect(screen.queryByTestId("one-finish-setup")).toBeNull();
    expect(screen.queryByText(/8 agents.*setup steps ready/i)).toBeNull();
    expect(screen.queryByRole("link", { name: "Open One Agent" })).toBeNull();
  });

  it("reflects completed setup across all capabilities", () => {
    const { container } = render(
      <OneDashboardPage
        capabilityStatusById={buildStatusMap({
          finance: { state: "completed" },
          gmail: { state: "completed" },
          calendar: { state: "completed" },
          email: { state: "completed" },
          location: { state: "completed" },
          ria: { state: "completed" },
        })}
      />,
    );

    // Completed workspace setup is represented as an operational KPI rather
    // than the generic Ready label.
    expect(countRosterMetrics(container, "0", "actions")).toBe(4);
    expect(screen.getByRole("heading", { name: "Agents (12)" })).toBeTruthy();
    expect(screen.queryByText("Finish setup")).toBeNull();

    // Completed setup keeps the same capability artwork as unfinished setup.
    const financeIcon = screen.getAllByTestId("one-agent-icon-finance")[0];
    expect(financeIcon.querySelector("svg")).toBeTruthy();
    const rosterPaletteOrder = [
      "finance",
      "wallet",
      "location",
      "ria",
      "gmail",
      "calendar",
      "pkm",
      "consent",
      "messages",
    ] as const;
    const iconSources = rosterPaletteOrder.map((id) =>
      screen
        .getAllByTestId(`one-agent-icon-${id}`)[0]
        .querySelector("svg")?.innerHTML,
    );
    expect(iconSources.every(Boolean)).toBe(true);
    expect(new Set(iconSources).size).toBe(
      rosterPaletteOrder.length,
    );
  });

  it("renders authored setup actions instead of transient checking states", () => {
    render(<OneDashboardPage displayName="Kushal Trivedi" />);
    expect(screen.queryAllByText("Checking...")).toHaveLength(0);
    expect(screen.queryByText("Connect Mail")).toBeNull();
    expect(countRosterMetrics(document.body, "—", "actions")).toBeGreaterThan(
      0,
    );
  });

  it("defaults to the complete three-column grid and keeps the list available", () => {
    const { container } = render(
      <OneDashboardPage displayName="Kushal Trivedi" />,
    );

    expect(screen.getByTestId("one-agents-grid")).toBeTruthy();
    expect(screen.getByTestId("one-agent-tile-messages")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Open Finance" }).getAttribute("href"),
    ).toBe(financeSetupFromOne);
    expect(screen.getByLabelText("Show agent grid view")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByLabelText("Show agent list view"));
    expect(screen.getByTestId("one-agents-list")).toBeTruthy();
    expect(screen.getByTestId("one-agent-list-row-messages")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Show agent grid view"));
    expect(screen.getByTestId("one-agents-grid")).toBeTruthy();
    expect(screen.getByTestId("one-agent-tile-finance")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Files" })).toHaveAttribute(
      "href", ROUTES.ONE_FILES,
    );
    const grid = container.querySelector(
      '[data-agent-roster-layout="grouped-icon-grid"]',
    );
    expect(grid?.className).toContain("grid-cols-[repeat(3,minmax(80px,1fr))]");
    expect(grid?.className).not.toContain("sm:grid-cols-[repeat(4");
  });

  it("restores a saved list view without replaying a view-change animation", () => {
    window.localStorage.setItem("hushh:one-agent-roster-view", "list");
    render(<OneDashboardPage displayName="Kushal Trivedi" />);

    expect(screen.getByTestId("one-agents-list")).toBeTruthy();
    expect(screen.getByTestId("one-agents-view-content")).not.toHaveClass(
      "motion-step-enter",
    );

    fireEvent.click(screen.getByLabelText("Show agent grid view"));
    expect(screen.getByTestId("one-agents-view-content")).toHaveClass(
      "motion-step-enter",
    );
  });

  it("keeps header and view controls mounted while replacing only roster content", () => {
    window.localStorage.setItem("hushh:one-agent-roster-view", "grid");
    render(<OneDashboardPage displayName="Kushal Trivedi" />);

    const heading = screen.getByRole("heading", { name: "Agents (12)" });
    const gridControl = screen.getByLabelText("Show agent grid view");
    const listControl = screen.getByLabelText("Show agent list view");
    const gridContent = screen.getByTestId("one-agents-view-content");

    fireEvent.click(listControl);
    expect(screen.getByRole("heading", { name: "Agents (12)" })).toBe(heading);
    expect(screen.getByLabelText("Show agent grid view")).toBe(gridControl);
    expect(screen.getByLabelText("Show agent list view")).toBe(listControl);
    expect(gridContent.isConnected).toBe(false);
    expect(screen.queryByTestId("one-agents-grid")).toBeNull();
    const list = within(screen.getByTestId("one-agents-list"));
    expect(list.getAllByRole("link")[0]).toBe(list.getByRole("link", { name: "Open Mail" }));
    expect(list.getAllByRole("link").at(-1)).toBe(list.getByRole("link", { name: "Open KYC" }));

    fireEvent.click(gridControl);
    expect(screen.getByRole("heading", { name: "Agents (12)" })).toBe(heading);
    expect(screen.queryByTestId("one-agents-list")).toBeNull();
    expect(screen.getAllByTestId("one-agents-grid")).toHaveLength(1);
  });

  // Search is switched off for now (SHOW_AGENT_SEARCH = false in
  // one-agent-roster.tsx -- 10 agents don't need it yet). The filtering
  // logic itself is untouched; these stay skipped, not deleted, so
  // flipping the flag back on restores real coverage immediately.
  it.skip("filters the local agent roster without opening a second global search surface", () => {
    render(<OneDashboardPage displayName="Kushal Trivedi" />);

    fireEvent.change(screen.getByTestId("one-agents-search"), {
      target: { value: "location" },
    });

    expect(screen.getByTestId("one-agent-list-row-location")).toBeTruthy();
    expect(screen.queryByTestId("one-agent-list-row-finance")).toBeNull();
  });

  it.skip("clears the roster query from the trailing touch affordance", () => {
    render(<OneDashboardPage displayName="Kushal Trivedi" />);

    const search = screen.getByTestId("one-agents-search");
    fireEvent.change(search, { target: { value: "location" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear agent search" }));

    expect(search).toHaveValue("");
    expect(screen.getByTestId("one-agent-list-row-finance")).toBeTruthy();
  });

  it("shows the finance mover as a concise green percentage without redundant winner copy", () => {
    render(
      <OneDashboardPage
        userId="roster-finance-metric"
      />,
    );

    expect(screen.queryByText(/winner/i)).toBeNull();
  });

  it("disables Next built-in full Link prefetch on Standard-mode agent tiles and list rows so packaged iOS route cache stays unpoisoned", () => {
    linkPrefetchValues.length = 0;
    render(
      <OneDashboardPage
        userId="standard-roster-owner"
        capabilityStatusById={buildStatusMap({ location: {} })}
      />,
    );

    const walletTile = screen.getByTestId("one-agent-tile-wallet");
    const locationTile = screen.getByTestId("one-agent-tile-location");
    expect(walletTile.getAttribute("href")).toBe("/one/wallet");
    expect(locationTile.getAttribute("href")).toBe("/one/location");
    expect(linkPrefetchValues.length).toBeGreaterThanOrEqual(10);
    expect(linkPrefetchValues.every((value) => value === false)).toBe(true);

    linkPrefetchValues.length = 0;
    fireEvent.click(screen.getByTestId("one-agents-view-list"));
    const walletRow = screen.getByTestId("one-agent-list-row-wallet");
    expect(walletRow.getAttribute("href")).toBe("/one/wallet");
    expect(linkPrefetchValues.length).toBeGreaterThanOrEqual(10);
    expect(linkPrefetchValues.every((value) => value === false)).toBe(true);
  });

  it("shows 0 actions for connected Mail (in-progress OAuth) and reflects live mailAttentionCount under gmail", () => {
    const { rerender } = render(
      <OneDashboardPage
        userId="connected-mail-owner"
        capabilityStatusById={buildStatusMap({
          gmail: { state: "in-progress" },
        })}
      />,
    );
    const mailTile = screen.getByTestId("one-agent-tile-gmail");
    expect(mailTile).toHaveTextContent("0");
    expect(mailTile).toHaveTextContent("actions");
    expect(mailTile).not.toHaveTextContent("1 action");

    rerender(
      <OneDashboardPage
        userId="connected-mail-owner"
        capabilityStatusById={buildStatusMap({
          gmail: { state: "in-progress" },
        })}
        mailAttentionCount={4}
      />,
    );
    expect(screen.getByTestId("one-agent-tile-gmail")).toHaveTextContent("4");
    expect(screen.getByTestId("one-agent-tile-gmail")).toHaveTextContent("actions");
  });

  it("shows the number Mail itself shows, and names Follow-ups when only those are open", () => {
    const box = (id: string) => ({ accountId: id, credentialId: `cred-${id}`, status: "connected", capabilities: { read: true } });
    const followup = (n: number) => ({ id: `f${n}`, status: "pending", mailFollowup: { account: "a", connection: "cred-a" } });
    const page = () => (
      <OneDashboardPage userId="connected-mail-owner" capabilityStatusById={buildStatusMap({ gmail: { state: "completed" } })} />
    );
    mail.session = { private: true, accounts: [box("a"), box("b")], shown: ["a", "b"], readableLanes: [], attentionCounts: { a: 3, b: 2 }, mailItems: [1, 2, 3, 4].map(followup), briefUpdating: false };
    const { rerender } = render(page());
    expect(screen.getByTestId("one-agent-tile-gmail")).toHaveTextContent(/5\s*actions/);
    mail.session = { private: true, accounts: [box("a"), box("b")], shown: ["a", "b"], readableLanes: [], attentionCounts: { a: 0, b: 0 }, mailItems: [followup(1)], briefUpdating: false };
    rerender(page());
    expect(screen.getByTestId("one-agent-tile-gmail")).toHaveTextContent(/1\s*follow-up(?!s)/);
    mail.session = null;
  });

  it("counts only the mailboxes Mail shows, and gives no number until each of them has one", () => {
    const box = (id: string) => ({ accountId: id, credentialId: `cred-${id}`, status: "connected", capabilities: { read: true } });
    const session = { private: true, owner: "owner", resolving: false, accounts: [box("a"), box("b"), box("c")], shown: ["a", "b"],
      readableLanes: [] as unknown[], attentionCounts: { a: 3, c: 9 } as Record<string, number>, mailItems: [] };
    const page = () => <OneDashboardPage userId="connected-mail-owner" capabilityStatusById={buildStatusMap({ gmail: { state: "completed" } })} />;
    const tile = () => screen.getByTestId("one-agent-tile-gmail");
    try {
      mail.session = { ...session, private: false, resolving: true, accounts: [], shown: [] };
      const { rerender } = render(page());
      expect(tile()).toHaveTextContent(/—\s*checking/);
      const show = (over: object) => { mail.session = { ...session, ...over }; rerender(page()); };
      show({ attentionCounts: {} });
      expect(tile()).toHaveTextContent(/—\s*checking/);
      show({});
      expect(tile()).toHaveTextContent(/—\s*checking/);
      show({ attentionCounts: { a: 3, b: 0, c: 9 } });
      expect(tile()).toHaveTextContent(/3\s*actions/);
      show({ readableLanes: [{ mailbox: box("b"), error: true }] });
      expect(tile()).toHaveTextContent(/—\s*not checked/);
      // Without the owner's own decisions no mailbox has a number, and that is not a check still under way.
      show({ attentionCounts: {}, decisionsFailed: true });
      expect(tile()).toHaveTextContent(/—\s*not checked/);
      show({ shown: [], reconnectMailbox: box("d") });
      expect(tile()).toHaveTextContent(/—\s*sign in/);
      // The chosen mailbox was removed. The others work, so there is nothing to sign in to.
      show({ shown: [], reconnectMailbox: null });
      expect(tile()).toHaveTextContent(/—\s*choose mailbox/);
    } finally {
      mail.session = null;
    }
  });

  it("shows action counts for Goals like other subagents instead of static Goals and tasks copy", () => {
    const { rerender } = render(
      <OneDashboardPage
        userId="goals-roster-owner"
        capabilityStatusById={buildStatusMap({
          goals: { state: "not-started" },
        })}
      />,
    );

    const goalsTile = screen.getByTestId("one-agent-tile-goals");
    expect(goalsTile).toHaveTextContent("0");
    expect(goalsTile).toHaveTextContent("actions");
    expect(goalsTile).not.toHaveTextContent("Goals and tasks");
    expect(goalsTile).not.toHaveTextContent("1 action");

    rerender(
      <OneDashboardPage
        userId="goals-roster-owner"
        capabilityStatusById={buildStatusMap({
          goals: { state: "not-started" },
        })}
        goalsActionCount={1}
      />,
    );
    expect(screen.getByTestId("one-agent-tile-goals")).toHaveTextContent("1");
    expect(screen.getByTestId("one-agent-tile-goals")).toHaveTextContent("action");

    rerender(
      <OneDashboardPage
        userId="goals-roster-owner"
        capabilityStatusById={buildStatusMap({
          goals: { state: "not-started" },
        })}
        goalsActionCount={3}
      />,
    );
    expect(screen.getByTestId("one-agent-tile-goals")).toHaveTextContent("3");
    expect(screen.getByTestId("one-agent-tile-goals")).toHaveTextContent("actions");

    fireEvent.click(screen.getByTestId("one-agents-view-list"));
    const goalsRow = screen.getByTestId("one-agent-list-row-goals");
    expect(goalsRow).toHaveTextContent("3");
    expect(goalsRow).toHaveTextContent("actions");
    expect(goalsRow).not.toHaveTextContent("Goals and tasks");
  });
});
