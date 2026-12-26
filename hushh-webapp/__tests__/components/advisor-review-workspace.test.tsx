import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  act,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { AdvisorReview } from "@/lib/advisor-review/contract";
const mocks = vi.hoisted(() => ({
  view: vi.fn(),
  decrypt: vi.fn(),
  decide: vi.fn(),
  meeting: vi.fn(),
  time: vi.fn(),
  billing: vi.fn(),
  sandboxPayout: vi.fn(),
  calendarStatus: vi.fn(),
  request: vi.fn(),
  profile: vi.fn(),
  savePreferences: vi.fn(),
  send: vi.fn(),
  push: vi.fn(),
}));
vi.mock("@/lib/advisor-review/service", () => ({
  AdvisorReviewService: mocks,
  advisorRequest: mocks.request,
}));
vi.mock("@/lib/services/finance-profile-service", () => ({
  KaiProfileService: {
    getProfile: mocks.profile,
    savePreferences: mocks.savePreferences,
  },
}));
vi.mock("@/lib/services/google-calendar-service", () => ({ GoogleCalendarService: { status: mocks.calendarStatus } }));
vi.mock("next/navigation", () => ({ usePathname: () => "/ria/clients", useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/components/app-ui/finance-control-surface", () => ({
  KaiControlSurface: ({
    title,
    children,
    footer,
    open = true,
    onOpenChange,
  }: {
    title: ReactNode;
    children: ReactNode;
    footer?: ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) => open ? (
    <section role="dialog" aria-label="Advisor review">
      <h1>{title}</h1>
      {onOpenChange ? (
        <button type="button" aria-label="Dismiss dialog" onClick={() => onOpenChange(false)}>
          Close
        </button>
      ) : null}
      {children}
      {footer}
    </section>
  ) : null,
}));
import { AdvisorWorkspace } from "@/components/finance/advisor/advisor-workspace";
import { AdvisorDiscovery } from "@/components/finance/advisor/advisor-discovery";
import { unwindBackLayer } from "@/lib/navigation/back-layers";

const context = {
  userId: "advisor",
  vaultKey: "synthetic",
  vaultOwnerToken: "synthetic",
  getIdToken: async () => "synthetic",
  isCurrent: () => true,
};
const value: AdvisorReview = {
  id: "11111111-1111-4111-8111-111111111111",
  ownerUserId: "owner",
  ownerPersonRef: "22222222-2222-4222-8222-222222222222",
  advisorUserId: "advisor",
  advisorPersonRef: "33333333-3333-4333-8333-333333333333",
  ownerName: "Sample owner",
  advisorName: "Sample advisor",
  direction: "received",
  status: "pending",
  introduction: "Please review my allocation.",
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 604800000).toISOString(),
  serverNow: new Date().toISOString(),
  contentHash: "a".repeat(64),
  snapshotAvailable: false,
  meeting: null,
  plan: null,
  planRevision: 0,
};
const preferences = {
  investment_horizon: "long_term",
  drawdown_response: "stay",
  volatility_preference: "moderate",
  advisor_service: null,
};
const suggested = {
  userId: "suggested",
  personRef: "44444444-4444-4444-8444-444444444444",
  name: "Service-matched advisor",
  bio: "",
  crd: "123",
  verified: true,
  servicesOffered: ["Portfolio Management"],
  ready: true,
  keyId: "synthetic-key",
  publicKeyJwk: {},
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(window.matchMedia).mockImplementation((query) => ({
    matches: false, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  mocks.view.mockResolvedValue({ ...value });
  mocks.sandboxPayout.mockResolvedValue({ mode: "test", setup: "setup_required", latest: null });
  mocks.calendarStatus.mockResolvedValue({ status: "disconnected", connected: false });
  mocks.profile.mockResolvedValue({ preferences: { ...preferences } });
  mocks.savePreferences.mockResolvedValue({
    preferences: { ...preferences, advisor_service: "portfolio_management" },
  });
  mocks.request.mockResolvedValue({ items: [suggested] });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: false,
  });
});

async function openAll(choose = vi.fn(), scoped = context) {
  const rendered = render(<AdvisorDiscovery context={scoped} onChoose={choose} />);
  fireEvent.click(screen.getByRole("tab", { name: "All", exact: true }));
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith(
    scoped, "/candidates", "POST", { scope: "global", query: "", page: 1 }, expect.any(AbortSignal),
  ));
  return rendered;
}

it("keeps matching opt-in and preserves the explicit introduction boundary", async () => {
  const choose = vi.fn();
  await openAll(choose);
  expect(mocks.profile).not.toHaveBeenCalled();
  expect(mocks.request.mock.calls.some(call => call[3].scope === "recommended")).toBe(false);
  expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Recommend advisor" }));
  await screen.findByText("What do you need help with?");
  expect(screen.queryByText(/not sure/i)).toBeNull();
  for (const label of ["Managing my investments", "Planning for retirement", "Planning around taxes", "Estate planning"])
    expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Managing my investments" }));
  await screen.findByText("Matches are based on stated services. Equal matches are tied.");
  expect(mocks.savePreferences).toHaveBeenCalledWith(expect.objectContaining({
    updates: { advisor_service: "portfolio_management" }, beforeEffect: expect.any(Function),
  }));
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith(context, "/candidates", "POST",
    { scope: "recommended", service: "portfolio_management" }, expect.any(AbortSignal)));
  fireEvent.click(await screen.findByRole("button", { name: "Open Service-matched advisor profile" }));
  expect(mocks.push).toHaveBeenCalledWith(`/people/${suggested.personRef}?from=%2Fria%2Fclients`);
  expect(mocks.send).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Review introduction with Service-matched advisor" }));
  expect(choose).toHaveBeenCalledWith(suggested);
  expect(mocks.send).not.toHaveBeenCalled();
});

it("reuses a saved choice and unwinds recommendations before route Back", async () => {
  mocks.profile.mockResolvedValue({ preferences: { ...preferences, advisor_service: "portfolio_management" } });
  await openAll();
  fireEvent.click(screen.getByRole("button", { name: "Recommend advisor" }));
  await screen.findByText("Matches are based on stated services. Equal matches are tied.");
  expect(screen.queryByText("What do you need help with?")).toBeNull();
  expect(mocks.savePreferences).not.toHaveBeenCalled();
  act(() => { expect(unwindBackLayer("/ria/clients")).toBe(true); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Recommend advisor" })).toHaveAttribute("aria-pressed", "false"));
});

it("consumes Back during persistence and discards a retired vault response", async () => {
  let finish!: (value: unknown) => void;
  mocks.savePreferences.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  let current = true;
  const scoped = { ...context, isCurrent: () => current };
  const rendered = await openAll(vi.fn(), scoped);
  fireEvent.click(screen.getByRole("button", { name: "Recommend advisor" }));
  fireEvent.click(await screen.findByRole("button", { name: "Managing my investments" }));
  act(() => { expect(unwindBackLayer("/ria/clients")).toBe(true); });
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  current = false;
  finish({ preferences: { ...preferences, advisor_service: "portfolio_management" } });
  rendered.rerender(<AdvisorDiscovery context={scoped} onChoose={vi.fn()} />);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.request.mock.calls.some(call => call[3].scope === "recommended")).toBe(false);
});

it("loads All continuously, deduplicates rows, and ignores a late response after changing tabs", async () => {
  let notify!: IntersectionObserverCallback;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe = vi.fn(); disconnect = vi.fn(); unobserve = vi.fn();
  });
  let finish!: (value: unknown) => void;
  const second = { ...suggested, userId: "zebra", personRef: "55555555-5555-4555-8555-555555555555", name: "Zebra advisor" };
  mocks.request.mockImplementation(async (_ctx, _path, _method, body) => {
    if (body.scope === "global" && body.page === 2) return new Promise(resolve => { finish = resolve; });
    return { items: [suggested], hasMore: body.scope === "global", directory: null };
  });
  await openAll();
  await screen.findByTestId("advisor-list-sentinel");
  act(() => { notify([{ isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver); });
  await waitFor(() => expect(mocks.request.mock.calls.filter(call => call[3].page === 2)).toHaveLength(1));
  await act(async () => { finish({ items: [suggested, second], hasMore: false, directory: null }); });
  expect(screen.getAllByTestId("advisor-person-row")).toHaveLength(2);
  fireEvent.change(screen.getByRole("textbox", { name: "Advisor name" }), { target: { value: "another" } });
  await waitFor(() => expect(mocks.request.mock.calls.some(call => call[3].query === "another")).toBe(true));
  act(() => { notify([{ isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver); });
  fireEvent.click(screen.getByRole("tab", { name: "Nearby" }));
  await act(async () => { finish({ items: [second], hasMore: false, directory: null }); });
  expect(screen.queryByText("Zebra advisor")).toBeNull();
  vi.unstubAllGlobals();
});

it("opens directly on All with verified advisors, deduplicates identical profiles, and exposes Recommend advisor on every tab", async () => {
  const dupA = {
    ...suggested,
    userId: "u1",
    personRef: "66666666-6666-4666-8666-666666666666",
    name: "Andrew Garrett Kirkland",
    crd: "",
    bio: "Official IAPD records list Andrew Garrett Kirkland",
  };
  const dupB = {
    ...dupA,
    userId: "u2",
    personRef: "77777777-7777-4777-8777-777777777777",
  };
  mocks.request.mockResolvedValue({ items: [dupA, dupB], hasMore: false, directory: null });
  render(<AdvisorDiscovery context={context} onChoose={vi.fn()} />);
  expect(screen.getByRole("tab", { name: "All", exact: true })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByTestId("advisor-recommend-banner")).toBeVisible();
  expect(screen.getByRole("button", { name: "Recommend advisor" })).toBeVisible();
  await waitFor(() => expect(screen.getAllByTestId("advisor-person-row")).toHaveLength(1));
  fireEvent.click(screen.getByRole("tab", { name: "Network", exact: true }));
  expect(screen.getByRole("button", { name: "Recommend advisor" })).toBeVisible();
});

it("filters recommendations on the server, surfaces available verified fallback advisors honestly when zero offer the chosen service, and scans location + network", async () => {
  mocks.profile.mockResolvedValue({ preferences: { ...preferences, advisor_service: "estate_planning" } });
  mocks.request.mockImplementation(async (_ctx, _path, _method, body) => ({
    items: body.scope === "recommended" ? [] : [suggested], directory: null, hasMore: false,
  }));
  await openAll();
  fireEvent.click(screen.getByRole("button", { name: "Recommend advisor" }));
  await screen.findByText(/No advisors offering this service/);
  expect(await screen.findByText("Available verified advisors")).toBeVisible();
  expect(screen.getByText(suggested.name)).toBeVisible();
  expect(screen.getByRole("button", { name: /Match Portfolio Management \(1\)/ })).toBeVisible();

  fireEvent.change(screen.getByRole("combobox", { name: "Recommendation country" }), { target: { value: "US" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Recommendation ZIP or PIN code" }), { target: { value: "98033" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply location" }));
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith(
    context, "/candidates", "POST",
    { scope: "nearby", postalCode: "98033", radiusMiles: 25, page: 1 }, expect.any(AbortSignal),
  ));

  fireEvent.change(screen.getByRole("textbox", { name: "Advisor name" }), { target: { value: "Late advisor" } });
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith(context, "/candidates", "POST",
    { scope: "recommended", service: "estate_planning", query: "Late advisor" }, expect.any(AbortSignal)));
  await waitFor(() => expect(screen.queryByText(suggested.name)).toBeNull());
});

it("deduplicates same-CRD network and directory profiles, matches network services directly, keeps primary match on name search, and preserves active state when Change choice is dismissed", async () => {
  const dirKirkland = {
    ...suggested,
    userId: "dir-kirkland",
    personRef: "88888888-8888-4888-8888-888888888881",
    name: "Andrew Garrett Kirkland",
    crd: "7413463",
    servicesOffered: ["Portfolio Management"],
  };
  const netKirkland = {
    ...suggested,
    userId: "net-kirkland",
    personRef: "88888888-8888-4888-8888-888888888882",
    name: "Andrew Garrett Kirkland",
    crd: "7413463",
    bio: "Official IAPD records list Andrew Garrett Kirkland under CRD 7413463.",
    servicesOffered: ["Tax Planning", "Portfolio Management"],
  };
  mocks.profile.mockResolvedValue({ preferences: { ...preferences, advisor_service: "tax_planning" } });
  mocks.request.mockImplementation(async (_ctx, _path, _method, body) => {
    if (body.scope === "recommended") {
      // Simulate directory recommended missing non-public network account & name query miss
      return { items: body.service === "portfolio_management" && !body.query ? [dirKirkland] : [], directory: null, hasMore: false };
    }
    if (body.scope === "connections") {
      return { items: [netKirkland], directory: null, hasMore: false };
    }
    return { items: [dirKirkland], directory: null, hasMore: false };
  });

  await openAll();
  fireEvent.click(screen.getByRole("button", { name: "Recommend advisor" }));

  // Tax Planning matches netKirkland directly as a primary match (no false fallback banner!)
  await waitFor(() => expect(screen.getAllByTestId("advisor-person-row")).toHaveLength(1));
  expect(screen.queryByTestId("advisor-recommend-fallback-notice")).toBeNull();
  expect(screen.getByText(/In your network · Lists Tax Planning among their services\./)).toBeVisible();

  // Opening Change choice and dismissing it keeps Recommend advisor ON with Tax Planning active
  fireEvent.click(screen.getByRole("button", { name: "Change choice" }));
  await screen.findByText("What do you need help with?");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss dialog" }));
  expect(screen.getByRole("button", { name: "Recommend advisor" })).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(screen.getAllByTestId("advisor-person-row")).toHaveLength(1));

  // Switching to Portfolio Management via Change choice deduplicates same-CRD into 1 row
  fireEvent.click(screen.getByRole("button", { name: "Change choice" }));
  fireEvent.click(await screen.findByRole("button", { name: "Managing my investments" }));
  await waitFor(() => expect(screen.getAllByTestId("advisor-person-row")).toHaveLength(1));
  expect(screen.queryByText("Other verified advisors available")).toBeNull();

  // Typing "Andrew" in Filter matched advisors keeps Andrew as the primary match
  fireEvent.change(screen.getByRole("textbox", { name: "Advisor name" }), { target: { value: "Andrew" } });
  await waitFor(() => expect(screen.getAllByTestId("advisor-person-row")).toHaveLength(1));
  expect(screen.queryByTestId("advisor-recommend-fallback-notice")).toBeNull();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("withholds the snapshot and scheduling until advisor acceptance is acknowledged", async () => {
  render(
    <AdvisorWorkspace id={value.id} context={context} onClose={vi.fn()} />,
  );
  await screen.findByRole("button", { name: "Accept & connect" });
  expect(mocks.decrypt).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("heading", { name: "Finance snapshot" }),
  ).toBeNull();
  mocks.decide.mockRejectedValue(
    new Error("Acceptance could not be confirmed."),
  );
  fireEvent.click(screen.getByRole("button", { name: "Accept & connect" }));
  await screen.findByRole("alert");
  expect(mocks.decide).toHaveBeenCalledWith(context, value.id, "accept", undefined);
  expect(mocks.decrypt).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("button", { name: "Review Calendar booking" }),
  ).toBeNull();
});

it("offers plain Accept for an existing connection and waits for authorized snapshot access", async () => {
  mocks.view.mockResolvedValue({ ...value, alreadyConnected: true });
  render(<AdvisorWorkspace id={value.id} context={context} onClose={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Accept", exact: true }));
  await waitFor(() => expect(mocks.decide).toHaveBeenCalledWith(context, value.id, "accept", true));
  expect(mocks.decrypt).not.toHaveBeenCalled();
});

it("consumes Back while acceptance settles, then closes the workspace before its route", async () => {
  let complete!: () => void;
  mocks.decide.mockReturnValue(
    new Promise<void>((resolve) => {
      complete = resolve;
    }),
  );
  const close = vi.fn();
  render(<AdvisorWorkspace id={value.id} context={context} onClose={close} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Accept & connect" }),
  );
  expect(unwindBackLayer("/ria/clients")).toBe(true);
  expect(close).not.toHaveBeenCalled();
  complete();
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Accept & connect" }),
    ).not.toBeDisabled(),
  );
  expect(unwindBackLayer("/ria/clients")).toBe(true);
  expect(close).toHaveBeenCalledOnce();
});

it("offers a Calendar recovery path without marking a failed booking as confirmed", async () => {
  mocks.view.mockResolvedValue({
    ...value,
    status: "accepted",
    meeting: {
      id: "meeting",
      status: "agreed",
      startAt: new Date(Date.now() + 86400000).toISOString(),
      endAt: new Date(Date.now() + 88200000).toISOString(),
      timeZone: "UTC",
    },
  });
  mocks.meeting.mockRejectedValue(
    new Error(
      "Connect Google Calendar and allow scheduling before booking. Your request is saved.",
    ),
  );
  render(
    <AdvisorWorkspace id={value.id} context={context} onClose={vi.fn()} />,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Review Calendar booking" }),
  );
  await screen.findByRole("alert");
  expect(
    await screen.findByRole("link", { name: "Connect Google Calendar" }),
  ).toHaveAttribute("href", "/one/calendar");
  expect(screen.queryByRole("button", { name: "Confirm meeting" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Join Google Meet" })).toBeNull();
});

it("keeps billing explicitly unconfirmed until a provider status check and exposes Stripe setup", async () => {
  mocks.view.mockResolvedValue({
    ...value,
    status: "accepted",
    meeting: null,
    plan: {
      amountCents: 2000,
      currency: "usd",
      interval: "month",
      services: "A portfolio review each month.",
      cancellationTerms: "Cancel future renewals at any time.",
    },
    planRevision: 1,
  });
  mocks.billing.mockResolvedValue({ status: "past_due", mode: "test" });
  render(
    <AdvisorWorkspace id={value.id} context={context} onClose={vi.fn()} />,
  );
  fireEvent.click(await screen.findByRole("tab", { name: "Payment" }));
  await screen.findByRole("button", { name: "Check payment status" });
  expect(screen.queryByText(/Test subscription active/)).toBeNull();
  expect(await screen.findByRole("button", { name: "Set up test payouts" })).toBeEnabled();
  expect(screen.queryByRole("link", { name: /Stripe setup/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Check payment status" }));
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent("past due"),
  );
  expect(screen.queryByText(/Test subscription active/)).toBeNull();
});

it("keeps the plan available without a separate payout card once setup is ready", async () => {
  mocks.view.mockResolvedValue({ ...value, status: "accepted", meeting: null, plan: null });
  mocks.sandboxPayout.mockResolvedValue({ mode: "test", setup: "ready", latest: null });
  render(<AdvisorWorkspace id={value.id} context={context} onClose={vi.fn()} />);
  fireEvent.click(await screen.findByRole("tab", { name: "Payment" }));
  expect(await screen.findByText("Set a price and describe what’s included.")).toBeVisible();
  expect(screen.getByText("Offer or update a plan")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Sandbox payouts" })).toBeNull();
  expect(screen.queryByText("Test payouts")).toBeNull();
});

it("names the review for the person on each side", async () => {
  const rendered = render(<AdvisorWorkspace id={value.id} context={context} onClose={vi.fn()} />);
  expect(await screen.findByRole("heading", { name: "Client review" })).toBeVisible();
  rendered.unmount();
  mocks.view.mockResolvedValue({ ...value, direction: "outgoing" });
  render(<AdvisorWorkspace id={value.id} context={{ ...context, userId: "owner" }} onClose={vi.fn()} />);
  expect(await screen.findByRole("heading", { name: "Advisor review" })).toBeVisible();
});

it("opens a one-time Stripe return on Plan and only shows Paid after provider readback", async () => {
  mocks.view.mockResolvedValue({
    ...value,
    status: "accepted",
    direction: "outgoing",
    plan: {
      amountCents: 2500,
      currency: "usd",
      interval: "one_time",
      services: "One portfolio review and follow-up call.",
      cancellationTerms: "Cancel before the advisor starts work.",
    },
    planRevision: 2,
  });
  mocks.billing.mockResolvedValue({ mode: "test", status: "processing", planRevision: 2 });
  render(<AdvisorWorkspace id={value.id} context={{ ...context, userId: "owner" }}
    openPlan onClose={vi.fn()} />);
  expect(await screen.findByRole("tab", { name: "Payment" })).toHaveAttribute("aria-selected", "true");
  expect(await screen.findByText("Payment pending")).toBeVisible();
  expect(screen.queryByText(/^Paid /)).toBeNull();
  expect(screen.queryByRole("button", { name: "Pay $25.00" })).toBeNull();
  mocks.billing.mockResolvedValue({
    mode: "test", status: "paid", planRevision: 2, amountCents: 2500, paidAt: "2026-11-11T12:00:00Z",
  });
  fireEvent.click(screen.getByRole("button", { name: "Check payment status" }));
  expect(await screen.findByText(/^Paid \$25\.00/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Pay $25.00" })).toBeNull();
});

it("shows an earlier paid revision's amount with a single dollar sign", async () => {
  mocks.view.mockResolvedValue({
    ...value,
    status: "accepted",
    direction: "outgoing",
    plan: { amountCents: 3000, currency: "usd", interval: "one_time", services: "", cancellationTerms: "" },
    planRevision: 3,
  });
  mocks.billing.mockResolvedValue({
    mode: "test", status: "not_started", planRevision: 3,
    lastPayment: { amountCents: 2500, paidAt: "2026-11-11T12:00:00Z", status: "paid" },
  });
  render(<AdvisorWorkspace id={value.id} context={{ ...context, userId: "owner" }}
    openPlan onClose={vi.fn()} />);
  expect(await screen.findByText(/^Previous payment · \$25\.00 · /)).toBeVisible();
});

it.each(["owner", "advisor"])("reads and refreshes the %s’s own connected Calendar", async (userId) => {
  mocks.view.mockResolvedValue({ ...value, status: "accepted", direction: userId === "advisor" ? "received" : "outgoing" });
  mocks.calendarStatus.mockResolvedValueOnce({
    status: "connected", connected: true,
    accounts: [{ account_id: "default", google_email: `${userId}@example.test`, status: "connected", connected: true, access_level: "manage" }],
  });
  render(<AdvisorWorkspace id={value.id} context={{ ...context, userId }} onClose={vi.fn()} />);
  expect(await screen.findByText(`${userId}@example.test`)).toBeVisible();
  expect(mocks.calendarStatus).toHaveBeenCalledWith("synthetic", userId);
  expect(screen.getByRole("link", { name: "Manage Calendar" })).toBeVisible();
  fireEvent.focus(window);
  expect(await screen.findByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
  expect(screen.queryByText(`${userId}@example.test`)).toBeNull();
});

it("opens accepted reviews on Meeting and supports keyboard navigation without changing access", async () => {
  const close = vi.fn();
  mocks.view.mockResolvedValue({ ...value, status: "accepted", direction: "outgoing" });
  render(<AdvisorWorkspace id={value.id} context={{ ...context, userId: "owner" }} onClose={close} />);
  expect(await screen.findByRole("button", { name: "Cancel advisor review" })).toHaveTextContent(/^Cancel$/);
  const meeting = screen.getByRole("tab", { name: "Meeting" });
  expect(meeting).toHaveAttribute("aria-selected", "true");
  expect(await screen.findByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
  fireEvent.keyDown(meeting, { key: "ArrowRight" });
  expect(screen.getByRole("tab", { name: "Portfolio" })).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("link", { name: "Connect Google Calendar" })).toBeNull();
  expect(mocks.decide).not.toHaveBeenCalled();
  expect(unwindBackLayer("/ria/clients")).toBe(true);
  expect(close).toHaveBeenCalledOnce();
});
