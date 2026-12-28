import { feedPageTestMocks } from "./fixtures/feed-page-setup";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { FeedActionable } from "@/lib/feed/use-feed-actionables";
import { beforeEach, expect, it, vi } from "vitest";

import { FeedAttentionView } from "@/components/feed/feed-attention-view";
import { FeedPage } from "@/components/feed/feed-page";
const mocks = feedPageTestMocks();
import { CacheService } from "@/lib/services/cache-service";

beforeEach(() => {
  CacheService.getInstance().clear();
  mocks.resourceMissing = false;
  mocks.historyLoading = false;
  mocks.historyError = null;
  mocks.actionablesLoading = false;
  mocks.actionablesError = null;
  mocks.progressLoading = false;
  mocks.progressError = null;
  mocks.attentionCapabilities.mockResolvedValue({ enabled: false, admitted: false, revision: "off", policy_revision: "test" });
});

it("never acknowledges a hidden legacy page while attention admission is pending or enabled", async () => {
  let admit!: (value: { enabled: boolean; admitted: boolean; revision: string; policy_revision: string }) => void;
  mocks.attentionCapabilities.mockReturnValueOnce(new Promise(resolve => { admit = resolve; }));
  mocks.attentionPage.mockResolvedValue({ items: [], live: [], next_cursor: null, revision: "1", view: "for_you",
    overflow_count: 0, needs_you_count: 0, unread_count: 0, covered_operation_keys: [], config: { snooze_days: 30 } });
  mocks.markRead.mockClear();
  render(<FeedPage />);
  expect(mocks.markRead).not.toHaveBeenCalled();
  await act(async () => { admit({ enabled: true, admitted: false, revision: "1", policy_revision: "test" }); });
  expect(await screen.findByText("All clear")).toBeInTheDocument();
  expect(screen.queryByText("row-5")).not.toBeInTheDocument();
  expect(mocks.markRead).not.toHaveBeenCalled();
});


it.each(["page", "detail", "feedback"])("selects legacy without an error page when preview %s becomes disabled", async operation => {
  const disabled = vi.fn();
  const rejection = Object.assign(new Error("disabled"), { code: "FEED_ATTENTION_DISABLED" });
  mocks.attentionPage.mockResolvedValue({ items: [], live: [], covered_operation_keys: [], view: "for_you", config: { snooze_days: 30 } });
  mocks.attentionDetail.mockResolvedValue({ id: "a".repeat(64), children: [], agent: "location", why: "Requested", child_count: 0 });
  mocks.attentionFeedback.mockResolvedValue(undefined);
  if (operation === "page") mocks.attentionPage.mockRejectedValue(rejection);
  if (operation === "detail") mocks.attentionDetail.mockRejectedValue(rejection);
  if (operation === "feedback") mocks.attentionFeedback.mockRejectedValue(rejection);
  const view = render(<FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"} isCurrent={() => true}
    actions={[]} onOpen={vi.fn()} onDisabled={disabled} caseId={operation === "page" ? null : "a".repeat(64)} />);
  await waitFor(() => expect(disabled).toHaveBeenCalledOnce());
  expect(screen.queryByText("Feed could not refresh")).not.toBeInTheDocument();
  view.unmount();
});

it("selects legacy when a manual dismiss loses preview admission", async () => {
  const disabled = vi.fn();
  const item = { id: "a".repeat(64), material_version: "b".repeat(64), intent: "review_connections",
    children: [], agent: "connections", why: "Requested", child_count: 1, at: "2026-12-13T10:00:00Z", needs_you: true };
  mocks.attentionPage.mockResolvedValue({ items: [item], live: [], covered_operation_keys: [], view: "for_you", config: { snooze_days: 30 } });
  mocks.attentionFeedback.mockRejectedValue(Object.assign(new Error("disabled"), { code: "FEED_ATTENTION_DISABLED" }));
  const view = render(<FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"} isCurrent={() => true}
    actions={[]} onOpen={vi.fn()} onDisabled={disabled} />);
  await screen.findByText("1 request needs you");
  fireEvent.keyDown(screen.getByRole("button", { name: "Feed options" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Dismiss" }));
  await waitFor(() => expect(disabled).toHaveBeenCalledOnce());
  expect(mocks.attentionFeedback.mock.calls.at(-1)?.at(-1)).toBe("dismiss");
  expect(screen.queryByText("Feed could not refresh")).not.toBeInTheDocument();
  view.unmount();
});

it.each(["Allow", "Pay", "Send", "Share"])("opening a Feed case never runs %s", async label => {
  const execute = vi.fn();
  const onOpen = vi.fn();
  const action: FeedActionable = {
    id: "request", operationKey: "request:42", title: "Review request", description: "",
    icon: () => null, iconTone: "capability", sortAt: 1, onSelect: execute,
    actions: [{ key: label, label, tone: "primary", run: execute }],
  };
  const item = {
    id: "a".repeat(64), material_version: "b".repeat(64), intent: "information_request",
    agent: "connected_systems", state: "pending", why: "A decision is needed",
    child_count: 1, needs_you: true, at: "2026-12-13T10:00:00Z",
    children: [{ source_id: "42", operation_key: action.operationKey, state: "pending" }],
  };
  mocks.attentionPage.mockResolvedValue({
    items: [item], live: [], covered_operation_keys: [action.operationKey], view: "for_you",
    config: { snooze_days: 30 },
  });
  mocks.attentionDetail.mockResolvedValue(item);
  mocks.attentionFeedback.mockClear().mockResolvedValue(undefined);
  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[action]} onOpen={onOpen} onDisabled={vi.fn()} />
  );
  fireEvent.click(await screen.findByText(action.title));
  await waitFor(() => expect(mocks.attentionFeedback).toHaveBeenCalledExactlyOnceWith(
    expect.anything(), "feed-user", item, "seen"
  ));
  expect(mocks.attentionDetail).toHaveBeenLastCalledWith(expect.anything(), item.id);
  expect(screen.getByTestId("feed-actionable-request")).toBeInTheDocument();
  expect(execute).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
  view.unmount();
});

it.each([409, 503])("keeps current proof visible when marking it read returns %s", async status => {
  const id = "a".repeat(64);
  mocks.attentionPage.mockResolvedValue({ items: [], live: [], covered_operation_keys: [], view: "for_you", config: { snooze_days: 30 } });
  mocks.attentionDetail.mockResolvedValue({
    id, intent: "information_request", agent: "connected_systems", state: "running",
    why: "You requested this", at: "2026-12-13T10:00:00Z", child_count: 1,
    children: [{ source_id: "proof-1", state: "Approved yesterday" }],
  });
  mocks.attentionFeedback.mockRejectedValue(Object.assign(new Error("Write failed"), { status }));
  const view = render(<FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
    isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} caseId={id} />);
  expect(await screen.findByText("Couldn’t mark this as read.")).toBeInTheDocument();
  expect(screen.getByText("Approved yesterday")).toBeInTheDocument();
  expect(screen.queryByText(/This case is unavailable/)).not.toBeInTheDocument();
  view.unmount();
});

it("renders pinned live SOS alerts, persistent Needs you, and proof-grade price breakdown in detail", async () => {
  const sosCase = {
    id: "1".repeat(64), material_version: "2".repeat(64), intent: "location_emergency",
    agent: "location", category: "location", state: "active", why: "An emergency is active",
    tier: 0, needs_you: false, protected: true, child_count: 1, at: "2026-12-22T10:00:00Z",
    children: [{ source_id: "sos-1", operation_key: "location-grant:sos-1", state: "active" }],
  };
  const pricedCase = {
    id: "3".repeat(64), material_version: "4".repeat(64), intent: "information_request",
    agent: "drive", category: "drive", state: "pending", why: "A request needs your price",
    tier: 1, needs_you: true, protected: false, next_action: "Review price", child_count: 1,
    at: "2026-12-22T10:05:00Z", expires_at: "2026-12-27T10:05:00Z",
    children: [{ source_id: "req-1", operation_key: "document:req-1", state: "pending" }],
    proof: {
      people_count: 1, scope: "drive",
      money: { price_cents: 1000, hussh_fee_cents: 30, hussh_fee_bps: 300, processing_fee_cents: null, net_cents: null, currency: "usd" as const },
      term_expires_at: "2026-12-27T10:05:00Z", payout_state: null, negotiation: null,
      history: [{ state: "pending", at: "2026-12-22T10:05:00Z" }],
    },
  };
  mocks.attentionPage.mockResolvedValue({
    items: [pricedCase], live: [sosCase], needs_you_preview: [pricedCase],
    needs_you_count: 1, overflow_count: 0, unread_count: 1,
    covered_operation_keys: ["document:req-1"], view: "for_you", config: { snooze_days: 30 },
  });
  mocks.attentionDetail.mockResolvedValue(pricedCase);
  mocks.attentionFeedback.mockClear().mockResolvedValue(undefined);

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );

  expect(await screen.findByTestId("feed-attention-live")).toBeInTheDocument();
  expect(screen.getByText("Active emergency")).toBeInTheDocument();
  expect(screen.getAllByText("A request needs your price")).toHaveLength(1);
  expect(screen.getByText("$10.00")).toBeInTheDocument();

  fireEvent.click(screen.getByText("Review price"));
  const moneyBox = await screen.findByTestId("feed-attention-money");
  expect(moneyBox).toHaveTextContent("$10.00");
  expect(moneyBox).toHaveTextContent("Hussh fee (3%)");
  expect(moneyBox).toHaveTextContent("-$0.30");
  expect(moneyBox).toHaveTextContent("Settled after payment");
  expect(moneyBox).toHaveTextContent("Calculated after payment");
  expect(screen.getByTestId("feed-attention-proof")).toHaveTextContent("1 person");
  view.unmount();
});

it("keeps default For you action-only (omitting passive seller digest noise) and supports Show more 1 card per tap + direct confirmed card actions with backfill", async () => {
  const execute = vi.fn().mockResolvedValue("settled");
  const action: FeedActionable = {
    id: "pay-req",
    operationKey: "document:req-1",
    title: "Approve Drive request",
    description: "",
    icon: () => null,
    iconTone: "capability",
    sortAt: 2,
    actions: [{ key: "pay", label: "Pay", tone: "primary", run: execute }],
  };
  const card1 = {
    id: "1".repeat(64), material_version: "a".repeat(64), intent: "information_request",
    agent: "drive", state: "pending", why: "A request needs your price", child_count: 1,
    needs_you: true, is_urgent: true, at: "2026-12-24T09:00:00Z",
    children: [{ source_id: "req-1", operation_key: "document:req-1", state: "pending" }],
  };
  const card2 = {
    id: "2".repeat(64), material_version: "b".repeat(64), intent: "information_request",
    agent: "drive", state: "pending", why: "Second action card", child_count: 1,
    needs_you: true, at: "2026-12-24T08:00:00Z",
    children: [{ source_id: "req-2", operation_key: "document:req-2", state: "pending" }],
  };
  mocks.attentionPage
    .mockResolvedValueOnce({
      items: [card1], live: [], next_cursor: "cursor-2", remaining_count: 2,
      needs_you_count: 3, overflow_count: 0, unread_count: 3,
      covered_operation_keys: ["document:req-1"], view: "for_you",
      seller_digest: { subscriber_count: 3, earned_cents: 2733, scopes: ["drive"], window_days: 7 },
      config: { snooze_days: 30, act_today_cap: 5 },
    })
    .mockResolvedValueOnce({
      items: [card2], live: [], next_cursor: "cursor-3", remaining_count: 1,
      needs_you_count: 3, overflow_count: 0, unread_count: 3,
      covered_operation_keys: ["document:req-1", "document:req-2"], view: "for_you",
      config: { snooze_days: 30, act_today_cap: 5 },
    })
    .mockResolvedValueOnce({
      items: [card2], live: [], next_cursor: null, remaining_count: 0,
      needs_you_count: 1, overflow_count: 0, unread_count: 1,
      covered_operation_keys: ["document:req-2"], view: "for_you",
      config: { snooze_days: 30, act_today_cap: 5 },
    });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[action]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );

  expect(await screen.findByText("Approve Drive request")).toBeInTheDocument();
  // Passive seller digest stays out of default action-only For you view.
  expect(screen.queryByTestId("feed-attention-seller-digest")).not.toBeInTheDocument();
  expect(screen.getByText("Urgent")).toBeInTheDocument();

  // Show more adds 1 card per tap and displays remaining count.
  const showMore = screen.getByTestId("feed-attention-show-more");
  expect(showMore).toHaveTextContent("Show more (2 remaining)");
  fireEvent.click(showMore);
  expect(await screen.findByText("Second action card")).toBeInTheDocument();
  expect(screen.getByTestId("feed-attention-show-more")).toHaveTextContent("Show more (1 remaining)");

  // Direct inline Pay action requires confirmation tap before executing, then triggers backfill refresh.
  const payButton = screen.getByRole("button", { name: /Pay/i });
  fireEvent.click(payButton);
  expect(execute).not.toHaveBeenCalled();
  fireEvent.click(payButton);
  await waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mocks.attentionPage).toHaveBeenCalledTimes(3));
  view.unmount();
});

it("preserves page 2 items across parent re-renders and read-only feed events and guards More double-clicks", async () => {
  const item1 = {
    id: "1".repeat(64), material_version: "a".repeat(64), intent: "information_request",
    agent: "drive", state: "done", why: "Page one item", child_count: 1, needs_you: false,
    at: "2026-12-22T10:00:00Z", children: [],
  };
  const item2 = {
    id: "2".repeat(64), material_version: "b".repeat(64), intent: "information_request",
    agent: "drive", state: "done", why: "Page two item", child_count: 1, needs_you: false,
    at: "2026-12-22T09:00:00Z", children: [],
  };
  let resolvePage2!: (value: unknown) => void;
  mocks.attentionPage
    .mockResolvedValueOnce({
      items: [item1], live: [], next_cursor: "cursor-2", covered_operation_keys: [],
      view: "for_you", config: { snooze_days: 30 },
    })
    .mockImplementationOnce(() => new Promise(resolve => { resolvePage2 = resolve; }));

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={() => undefined} onCaseClose={() => undefined} />
  );
  expect(await screen.findByText("Page one item")).toBeInTheDocument();
  const moreBtn = screen.getByTestId("feed-attention-show-more");
  fireEvent.click(moreBtn);
  fireEvent.click(moreBtn);
  expect(moreBtn).toBeDisabled();
  await waitFor(() => expect(mocks.attentionPage).toHaveBeenCalledTimes(2));

  await act(async () => {
    resolvePage2({
      items: [item2], live: [], next_cursor: null, covered_operation_keys: [],
      view: "for_you", config: { snooze_days: 30 },
    });
  });
  expect(await screen.findByText("Page two item")).toBeInTheDocument();

  // Re-render with fresh inline callbacks + dispatch a read-only feed event.
  view.rerender(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={() => undefined} onCaseClose={() => undefined} />
  );
  await act(async () => {
    window.dispatchEvent(new CustomEvent("hushh:feed-state-changed", { detail: { reason: "read" } }));
  });
  expect(screen.getByText("Page one item")).toBeInTheDocument();
  expect(screen.getByText("Page two item")).toBeInTheDocument();
  expect(mocks.attentionPage).toHaveBeenCalledTimes(2);
  view.unmount();
});

it("shows retry state when preferences fail to load and serializes rapid preference toggles", async () => {
  mocks.attentionPage.mockResolvedValue({
    items: [], live: [], next_cursor: null, covered_operation_keys: [],
    view: "for_you", config: { snooze_days: 30 },
  });
  const initialPrefs = {
    digest_times: ["09:00", "18:00"], quiet_hours_start: null, quiet_hours_end: null,
    focus_mode: false, subagent_tiers: {}, favourite_people: [], favourite_circles: [], muted: [],
  };
  mocks.attentionPreferences
    .mockRejectedValueOnce(new Error("network down"))
    .mockResolvedValueOnce(initialPrefs);

  let resolveFirstPatch!: (value: unknown) => void;
  mocks.attentionUpdatePreferences
    .mockImplementationOnce(() => new Promise(resolve => { resolveFirstPatch = resolve; }))
    .mockResolvedValueOnce({ ...initialPrefs, focus_mode: true, digest_times: ["08:00", "09:00", "18:00"] });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );
  await screen.findByText("All clear");
  fireEvent.click(screen.getByRole("button", { name: "Feed preferences" }));
  expect(await screen.findByText("Couldn’t load preferences.")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  const focusBtn = await screen.findByRole("button", { name: "Off" });
  const slotBtn = screen.getByRole("button", { name: "08:00" });

  // Rapid clicks before the first PATCH settles must serialize cleanly.
  fireEvent.click(focusBtn);
  fireEvent.click(slotBtn);
  expect(screen.getByRole("button", { name: "On" })).toHaveAttribute("aria-pressed", "true");
  expect(slotBtn).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(mocks.attentionUpdatePreferences).toHaveBeenCalledTimes(1));

  await act(async () => {
    resolveFirstPatch({ ...initialPrefs, focus_mode: true });
  });
  await waitFor(() => expect(mocks.attentionUpdatePreferences).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("button", { name: "On" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "08:00" })).toHaveAttribute("aria-pressed", "true");
  view.unmount();
});

it("opens grouped connection review instead of silently accepting an unspecified request and never marks navigation Done", async () => {
  const acceptFirst = vi.fn().mockResolvedValue(undefined);
  const groupedCard = {
    id: "9".repeat(64), material_version: "c".repeat(64), intent: "review_connections",
    agent: "connections", state: "pending", why: "2 requests need your review", child_count: 2,
    needs_you: true, at: "2026-12-24T09:00:00Z",
    children: [
      { source_id: "req-a", operation_key: "connection-request:req-a", state: "pending" },
      { source_id: "req-b", operation_key: "connection-request:req-b", state: "pending" },
    ],
  };
  const actions: FeedActionable[] = [
    {
      id: "connection:req-a",
      operationKey: "connection-request:req-a",
      title: "Alice",
      description: "Wants to connect",
      icon: () => null,
      iconTone: "capability",
      sortAt: 2,
      actions: [{ key: "confirm", label: "Confirm", tone: "primary", run: acceptFirst }],
    },
    {
      id: "connection:req-b",
      operationKey: "connection-request:req-b",
      title: "Bob",
      description: "Wants to connect",
      icon: () => null,
      iconTone: "capability",
      sortAt: 1,
      actions: [{ key: "confirm", label: "Confirm", tone: "primary", run: vi.fn() }],
    },
  ];
  mocks.attentionPage.mockResolvedValue({
    items: [groupedCard], live: [], next_cursor: null, remaining_count: 0,
    covered_operation_keys: ["connection-request:req-a", "connection-request:req-b"],
    view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
  });
  mocks.attentionDetail.mockResolvedValue(groupedCard);
  mocks.attentionFeedback.mockResolvedValue({ ok: true });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={actions} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );

  expect(await screen.findByText("2 requests need you")).toBeInTheDocument();
  // Grouped card must NOT bind Confirm directly to an arbitrary child.
  expect(screen.queryByRole("button", { name: /Confirm/i })).not.toBeInTheDocument();
  const reviewBtn = screen.getByRole("button", { name: "Review 2 requests" });
  fireEvent.click(reviewBtn);
  expect(acceptFirst).not.toHaveBeenCalled();
  // Opening grouped review is navigation, not a settled mutation: never show "Done".
  expect(screen.queryByText("Done")).not.toBeInTheDocument();
  await waitFor(() => expect(mocks.attentionDetail).toHaveBeenCalledWith(expect.anything(), "9".repeat(64)));
  view.unmount();
});

it("only marks explicitly settled actions Done, surfaces OwnerFacingConsentError, shows requester name on 1-child review_connections, and hides buttons when needs_you is false", async () => {
  const { OwnerFacingConsentError } = await import("@/lib/consent/consent-owner-copy");
  const voidAction = vi.fn().mockResolvedValue(undefined);
  const navigatedAction = vi.fn().mockResolvedValue("navigated");
  const cancelledAction = vi.fn().mockResolvedValue("cancelled");
  const failingPay = vi.fn().mockRejectedValue(new OwnerFacingConsentError("Card declined by bank."));

  const singleConnectionCard = {
    id: "3".repeat(64), material_version: "d".repeat(64), intent: "review_connections",
    agent: "connections", state: "pending", why: "Wants to connect", child_count: 1,
    needs_you: true, at: "2026-12-24T09:00:00Z",
    children: [{ source_id: "req-1", operation_key: "connection-request:req-1", state: "pending" }],
  };
  const resolvedCard = {
    id: "4".repeat(64), material_version: "e".repeat(64), intent: "information_request",
    agent: "drive", state: "completed", why: "Already resolved", child_count: 1,
    needs_you: false, at: "2026-12-24T08:00:00Z",
    children: [{ source_id: "req-done", operation_key: "document:req-done", state: "completed" }],
  };
  const actions: FeedActionable[] = [
    {
      id: "connection:req-1",
      operationKey: "connection-request:req-1",
      title: "Priya Sharma",
      description: "Wants to connect",
      icon: () => null,
      iconTone: "capability",
      sortAt: 2,
      actions: [
        { key: "void-op", label: "Check", tone: "ghost", run: voidAction },
        { key: "nav-op", label: "Open checkout", tone: "ghost", run: navigatedAction },
        { key: "cancel-op", label: "Skip", tone: "ghost", run: cancelledAction },
        { key: "pay", label: "Pay $10", tone: "primary", run: failingPay },
      ],
    },
    {
      id: "doc:req-done",
      operationKey: "document:req-done",
      title: "Stale resolved doc",
      description: "",
      icon: () => null,
      iconTone: "capability",
      sortAt: 1,
      actions: [{ key: "approve", label: "Approve", tone: "primary", run: vi.fn() }],
    },
  ];
  mocks.attentionPage.mockResolvedValue({
    items: [singleConnectionCard, resolvedCard], live: [], next_cursor: null, remaining_count: 0,
    covered_operation_keys: ["connection-request:req-1", "document:req-done"],
    view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
  });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={actions} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );

  // Single-child review_connections renders requester identity, not "1 request needs you".
  expect(await screen.findByText("Priya Sharma")).toBeInTheDocument();
  expect(screen.queryByText("1 request needs you")).not.toBeInTheDocument();

  // Expand both categories in the waterfall card to inspect inline action buttons.
  fireEvent.click(within(screen.getByTestId("feed-attention-category-group-drive")).getByRole("button", { name: /Drive/i }));
  // Resolved card (needs_you === false) renders ZERO inline mutation buttons.
  expect(screen.queryByRole("button", { name: /Approve/i })).not.toBeInTheDocument();

  fireEvent.click(within(screen.getByTestId("feed-attention-category-group-connections")).getByRole("button", { name: /Connect/i }));

  // Void, navigated, and cancelled actions never show inline "Done" status or trigger refresh.
  fireEvent.click(screen.getByRole("button", { name: "Check" }));
  await waitFor(() => expect(voidAction).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Open checkout" }));
  await waitFor(() => expect(navigatedAction).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  await waitFor(() => expect(cancelledAction).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(mocks.attentionPage).toHaveBeenCalledTimes(1);

  // OwnerFacingConsentError surfaces its exact copy in the inline status row.
  const payBtn = screen.getByRole("button", { name: /Pay \$10/i });
  fireEvent.click(payBtn);
  fireEvent.click(payBtn);
  expect(await screen.findByText("Card declined by bank.")).toBeInTheDocument();
  expect(screen.getByRole("status")).not.toHaveTextContent("Done");
  view.unmount();
});

it("reveals strictly +1 card across server and pending boundaries, does not inflate on failed Show more, preserves expanded budget on feedback, and clamps limit <= 50", async () => {
  const makeCard = (n: number) => ({
    id: String(n).padStart(64, "0"),
    material_version: "a".repeat(64),
    intent: "information_request",
    agent: "drive",
    state: "pending",
    why: `Server card ${n}`,
    child_count: 1,
    needs_you: true,
    at: `2026-12-24T0${n % 10}:00:00Z`,
    children: [{ source_id: `s-${n}`, operation_key: `op:s-${n}`, state: "pending" }],
  });
  const pendingActions: FeedActionable[] = [1, 2, 3].map(n => ({
    id: `pending-${n}`,
    operationKey: `op:p-${n}`,
    title: `Pending item ${n}`,
    description: "",
    icon: () => null,
    iconTone: "capability",
    sortAt: n,
    actions: [],
  }));
  const initialItems = [1, 2, 3, 4].map(makeCard);
  mocks.attentionPage
    // First load: 4 server cards + 1 pending = 5 visible (1 server remaining + 2 pending remaining = 3).
    .mockResolvedValueOnce({
      items: initialItems, live: [], next_cursor: "c-5", remaining_count: 1,
      covered_operation_keys: initialItems.map(c => c.children[0]!.operation_key),
      view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    })
    // Failed Show more must not inflate budget.
    .mockRejectedValueOnce(new Error("transient network"))
    // Successful Show more adds 5th server card -> budget becomes 6 (5 server + 1 pending = 6).
    .mockResolvedValueOnce({
      items: [makeCard(5)], live: [], next_cursor: null, remaining_count: 0,
      covered_operation_keys: [...initialItems, makeCard(5)].map(c => c.children[0]!.operation_key),
      view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    })
    // After dismiss feedback, refresh must pass expanded limit (7).
    .mockResolvedValueOnce({
      items: [...initialItems, makeCard(5)], live: [], next_cursor: null, remaining_count: 0,
      covered_operation_keys: [...initialItems, makeCard(5)].map(c => c.children[0]!.operation_key),
      view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    });
  mocks.attentionFeedback.mockResolvedValue({ ok: true });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={pendingActions} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );

  expect(await screen.findByText("Server card 1")).toBeInTheDocument();
  expect(screen.getByText("Pending item 1")).toBeInTheDocument();
  expect(screen.queryByText("Pending item 2")).not.toBeInTheDocument();
  expect(screen.getByTestId("feed-attention-show-more")).toHaveTextContent("Show more (3 remaining)");

  // Failed Show more does not reveal extra pending items.
  fireEvent.click(screen.getByTestId("feed-attention-show-more"));
  expect(await screen.findByRole("button", { name: "Refresh Feed" })).toBeInTheDocument();
  expect(screen.queryByText("Pending item 2")).not.toBeInTheDocument();

  // Succeeding Show more adds strictly +1 server card (no pending double-count jump).
  fireEvent.click(screen.getByTestId("feed-attention-show-more"));
  expect(await screen.findByText("Server card 5")).toBeInTheDocument();
  expect(screen.queryByText("Pending item 2")).not.toBeInTheDocument();
  expect(screen.getByTestId("feed-attention-show-more")).toHaveTextContent("Show more (2 remaining)");

  // Next Show more reveals strictly +1 pending item (Pending item 2, not 3).
  fireEvent.click(screen.getByTestId("feed-attention-show-more"));
  expect(await screen.findByText("Pending item 2")).toBeInTheDocument();
  expect(screen.queryByText("Pending item 3")).not.toBeInTheDocument();
  expect(screen.getByTestId("feed-attention-show-more")).toHaveTextContent("Show more (1 remaining)");

  // Dismiss feedback preserves expanded budget (limit=7) instead of collapsing back to 5.
  fireEvent.keyDown(screen.getAllByRole("button", { name: "Feed options" })[0]!, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Dismiss" }));
  await waitFor(() => expect(mocks.attentionFeedback).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mocks.attentionPage).toHaveBeenLastCalledWith(expect.anything(), "for_you", null, 7));
  view.unmount();

  // Upper clamp: even with 52 visible cards, Show more clamps refresh limit to 50.
  mocks.attentionPage.mockReset();
  const fiftyTwo = Array.from({ length: 52 }, (_, i) => makeCard(i + 1));
  mocks.attentionPage
    .mockResolvedValueOnce({
      items: fiftyTwo, live: [], next_cursor: "c-53", remaining_count: 1,
      covered_operation_keys: fiftyTwo.map(c => c.children[0]!.operation_key),
      view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    })
    .mockResolvedValueOnce({
      items: [makeCard(53)], live: [], next_cursor: null, remaining_count: 0,
      covered_operation_keys: [...fiftyTwo, makeCard(53)].map(c => c.children[0]!.operation_key),
      view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    })
    .mockResolvedValueOnce({
      items: fiftyTwo, live: [], next_cursor: null, remaining_count: 0,
      covered_operation_keys: fiftyTwo.map(c => c.children[0]!.operation_key),
      view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    });
  mocks.attentionFeedback.mockClear();

  const largeView = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );
  expect(await screen.findByText("Server card 1")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("feed-attention-show-more"));
  expect(await screen.findByText("Server card 53")).toBeInTheDocument();
  fireEvent.keyDown(screen.getAllByRole("button", { name: "Feed options" })[0]!, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Dismiss" }));
  await waitFor(() => expect(mocks.attentionPage).toHaveBeenLastCalledWith(expect.anything(), "for_you", null, 50));
  largeView.unmount();
});

it("keeps 15-second auto-refresh polling active after tapping Show more and preserves expanded budget for incoming urgent/SOS cards", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const item1 = {
      id: "1".repeat(64), material_version: "a".repeat(64), intent: "information_request",
      agent: "drive", state: "pending", why: "Initial action", child_count: 1, needs_you: true,
      at: "2026-12-24T09:00:00Z", children: [],
    };
    const item2 = {
      id: "2".repeat(64), material_version: "b".repeat(64), intent: "information_request",
      agent: "drive", state: "pending", why: "Expanded action", child_count: 1, needs_you: true,
      at: "2026-12-24T08:00:00Z", children: [],
    };
    const urgentSos = {
      id: "9".repeat(64), material_version: "z".repeat(64), intent: "emergency_alert",
      agent: "location", state: "active", why: "Emergency alert active", child_count: 1,
      needs_you: true, protected: true, is_urgent: true, at: "2026-12-24T09:05:00Z", children: [],
    };
    mocks.attentionPage
      .mockResolvedValueOnce({
        items: [item1], live: [], next_cursor: "cursor-2", remaining_count: 1,
        covered_operation_keys: [], view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
      })
      .mockResolvedValueOnce({
        items: [item2], live: [], next_cursor: null, remaining_count: 0,
        covered_operation_keys: [], view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
      })
      .mockResolvedValueOnce({
        items: [item1, item2], live: [urgentSos], next_cursor: null, remaining_count: 0,
        covered_operation_keys: [], view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
      });

    const view = render(
      <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
        isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
    );
    expect(await screen.findByText("Initial action")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("feed-attention-show-more"));
    expect(await screen.findByText("Expanded action")).toBeInTheDocument();
    expect(mocks.attentionPage).toHaveBeenCalledTimes(2);

    // 15-second auto-refresh poll must still run with expanded limit=6 and surface new urgent/SOS cards.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    await waitFor(() => expect(mocks.attentionPage).toHaveBeenCalledTimes(3));
    expect(mocks.attentionPage).toHaveBeenLastCalledWith(expect.anything(), "for_you", null, 6);
    expect(await screen.findByText("Emergency alert active")).toBeInTheDocument();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("resets armed confirmation when a shared Feed case replaces request A with request B (A -> B)", async () => {
  const runA = vi.fn().mockResolvedValue("settled");
  const runB = vi.fn().mockResolvedValue("settled");
  const sharedCaseId = "c".repeat(64);
  const caseWithA = {
    id: sharedCaseId, material_version: "1".repeat(64), intent: "review_connections",
    agent: "connections", state: "pending", why: "Wants to connect", child_count: 1,
    needs_you: true, at: "2026-12-24T09:00:00Z",
    children: [{ source_id: "req-a", operation_key: "connection-request:req-a", state: "pending" }],
  };
  const caseWithB = {
    id: sharedCaseId, material_version: "2".repeat(64), intent: "review_connections",
    agent: "connections", state: "pending", why: "Wants to connect", child_count: 1,
    needs_you: true, at: "2026-12-24T09:01:00Z",
    children: [{ source_id: "req-b", operation_key: "connection-request:req-b", state: "pending" }],
  };
  const actionA: FeedActionable = {
    id: "connection:req-a", operationKey: "connection-request:req-a", title: "Alice",
    description: "Wants to connect", icon: () => null, iconTone: "capability", sortAt: 2,
    actions: [{ key: "confirm", label: "Confirm", tone: "primary", run: runA }],
  };
  const actionB: FeedActionable = {
    id: "connection:req-b", operationKey: "connection-request:req-b", title: "Bob",
    description: "Wants to connect", icon: () => null, iconTone: "capability", sortAt: 1,
    actions: [{ key: "confirm", label: "Confirm", tone: "primary", run: runB }],
  };
  mocks.attentionPage
    .mockResolvedValueOnce({
      items: [caseWithA], live: [], next_cursor: null, remaining_count: 0,
      covered_operation_keys: ["connection-request:req-a"],
      view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    })
    .mockResolvedValueOnce({
      items: [caseWithB], live: [], next_cursor: null, remaining_count: 0,
      covered_operation_keys: ["connection-request:req-b"],
      view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    })
    .mockResolvedValueOnce({
      items: [], live: [], next_cursor: null, remaining_count: 0,
      covered_operation_keys: [],
      view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[actionA, actionB]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );

  // Arm Confirm on Alice (request A) — does not execute yet.
  expect(await screen.findByText("Alice")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Confirm/i }));
  expect(runA).not.toHaveBeenCalled();

  // Refresh replaces A with B under the exact same shared case ID.
  await act(async () => {
    window.dispatchEvent(new CustomEvent("hushh:feed-state-changed", { detail: { reason: "action" } }));
  });
  expect(await screen.findByText("Bob")).toBeInTheDocument();

  // First tap on B must arm B only (neither A nor B runs); second tap runs B once.
  const bobConfirm = screen.getByRole("button", { name: /Confirm/i });
  expect(bobConfirm).toHaveTextContent("Confirm");
  fireEvent.click(bobConfirm);
  expect(runA).not.toHaveBeenCalled();
  expect(runB).not.toHaveBeenCalled();

  fireEvent.click(bobConfirm);
  await waitFor(() => expect(runB).toHaveBeenCalledTimes(1));
  expect(runA).not.toHaveBeenCalled();
  view.unmount();
});

it("does not overwrite Following when an in-flight For you action settles after switching tabs", async () => {
  let resolveForYouAction!: (outcome: "settled") => void;
  const slowAction = vi.fn().mockImplementation(
    () => new Promise<"settled">(resolve => { resolveForYouAction = resolve; }),
  );
  const forYouCard = {
    id: "7".repeat(64), material_version: "a".repeat(64), intent: "information_request",
    agent: "drive", state: "pending", why: "Pending in For you", child_count: 1,
    needs_you: true, at: "2026-12-24T09:00:00Z",
    children: [{ source_id: "r1", operation_key: "document:r1", state: "pending" }],
  };
  const followingCard = {
    id: "8".repeat(64), material_version: "b".repeat(64), intent: "connect",
    agent: "connections", state: "accepted", why: "Favourite update in Following", child_count: 1,
    needs_you: false, at: "2026-12-24T09:02:00Z", children: [],
  };
  const actions: FeedActionable[] = [{
    id: "doc:r1", operationKey: "document:r1", title: "Slow request",
    description: "", icon: () => null, iconTone: "capability", sortAt: 1,
    actions: [{ key: "approve", label: "Approve", tone: "primary", run: slowAction }],
  }];
  mocks.attentionPage.mockImplementation(async (_scope: unknown, requestedView: string) => {
    if (requestedView === "following") {
      return {
        items: [followingCard], live: [], next_cursor: null, remaining_count: 0,
        covered_operation_keys: [], view: "following", config: { snooze_days: 30, act_today_cap: 5 },
      };
    }
    return {
      items: [forYouCard], live: [], next_cursor: null, remaining_count: 0,
      covered_operation_keys: ["document:r1"], view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    };
  });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={actions} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );
  expect(await screen.findByText("Slow request")).toBeInTheDocument();

  // Start the action in For you, then switch to Following before it settles.
  const approveBtn = screen.getByRole("button", { name: /Approve/i });
  fireEvent.click(approveBtn);
  fireEvent.click(approveBtn);
  await waitFor(() => expect(slowAction).toHaveBeenCalledTimes(1));

  fireEvent.click(screen.getByRole("button", { name: "Following" }));
  expect(await screen.findByText("Favourite update in Following")).toBeInTheDocument();
  const callsBeforeSettle = mocks.attentionPage.mock.calls.length;

  await act(async () => {
    resolveForYouAction("settled");
  });
  // Late settlement from retired For you view must NOT fetch for_you or overwrite Following.
  expect(mocks.attentionPage).toHaveBeenCalledTimes(callsBeforeSettle);
  expect(screen.getByText("Favourite update in Following")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Following" })).toHaveAttribute("aria-pressed", "true");
  view.unmount();
});

it("reveals an unmatched local request via Show more even when 50 server cards are already visible", async () => {
  const fiftyCards = Array.from({ length: 50 }, (_, i) => ({
    id: String(i + 1).padStart(64, "0"),
    material_version: "a".repeat(64),
    intent: "information_request",
    agent: "drive",
    state: "pending",
    why: `Server card ${i + 1}`,
    child_count: 1,
    needs_you: true,
    at: "2026-12-24T09:00:00Z",
    children: [{ source_id: `s-${i + 1}`, operation_key: `op:s-${i + 1}`, state: "pending" }],
  }));
  const localPending: FeedActionable = {
    id: "local-only-51",
    operationKey: "op:local-51",
    title: "Local unmatched request #51",
    description: "",
    icon: () => null,
    iconTone: "capability",
    sortAt: 1,
    actions: [],
  };
  mocks.attentionPage.mockResolvedValue({
    items: fiftyCards, live: [], next_cursor: null, remaining_count: 0,
    covered_operation_keys: fiftyCards.map(c => c.children[0]!.operation_key),
    view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
  });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[localPending]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );

  expect(await screen.findByText("Server card 50")).toBeInTheDocument();
  expect(screen.queryByText("Local unmatched request #51")).not.toBeInTheDocument();
  const showMore = screen.getByTestId("feed-attention-show-more");
  expect(showMore).toHaveTextContent("Show more (1 remaining)");

  fireEvent.click(showMore);
  expect(await screen.findByText("Local unmatched request #51")).toBeInTheDocument();
  expect(screen.queryByTestId("feed-attention-show-more")).not.toBeInTheDocument();
  view.unmount();
});

it("keeps Following visible when a For you dismiss settles or errors after switching tabs", async () => {
  let resolveDismiss!: () => void;
  mocks.attentionFeedback.mockClear().mockImplementationOnce(
    () => new Promise<void>(resolve => { resolveDismiss = resolve; }),
  );
  const forYouCard = {
    id: "9".repeat(64), material_version: "a".repeat(64), intent: "reminder",
    agent: "reminders", state: "pending", why: "Pending reminder in For you", child_count: 1,
    needs_you: true, at: "2026-12-24T09:00:00Z", children: [],
  };
  const followingCard = {
    id: "8".repeat(64), material_version: "b".repeat(64), intent: "connect",
    agent: "connections", state: "accepted", why: "Quiet update in Following", child_count: 1,
    needs_you: false, at: "2026-12-24T09:02:00Z", children: [],
  };
  mocks.attentionPage.mockImplementation(async (_scope: unknown, requestedView: string) => {
    if (requestedView === "following") {
      return {
        items: [followingCard], live: [], next_cursor: null, remaining_count: 0,
        covered_operation_keys: [], view: "following", config: { snooze_days: 30, act_today_cap: 5 },
      };
    }
    return {
      items: [forYouCard], live: [], next_cursor: null, remaining_count: 0,
      covered_operation_keys: [], view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    };
  });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );
  expect(await screen.findByText("Pending reminder in For you")).toBeInTheDocument();

  fireEvent.keyDown(screen.getByRole("button", { name: "Feed options" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Dismiss" }));
  await waitFor(() => expect(mocks.attentionFeedback).toHaveBeenCalledTimes(1));

  fireEvent.click(screen.getByRole("button", { name: "Following" }));
  expect(await screen.findByText("Quiet update in Following")).toBeInTheDocument();
  const callsBeforeSettle = mocks.attentionPage.mock.calls.length;

  await act(async () => {
    resolveDismiss();
  });
  expect(mocks.attentionPage).toHaveBeenCalledTimes(callsBeforeSettle);
  expect(screen.getByText("Quiet update in Following")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Following" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByText("Feed could not refresh")).not.toBeInTheDocument();
  view.unmount();
});

it("preserves expanded server cards past 50 across 15s polling while capping each request at 50", async () => {
  vi.useFakeTimers();
  try {
    const cards = Array.from({ length: 51 }, (_, i) => ({
      id: String(i + 1).padStart(64, "0"),
      material_version: "a".repeat(64),
      intent: "reminder",
      agent: "reminders",
      state: "pending",
      why: `Server card ${i + 1}`,
      child_count: 1,
      needs_you: false,
      at: "2026-12-24T09:00:00Z",
      children: [],
    }));
    const requestedLimits: Array<number | undefined> = [];
    mocks.attentionPage.mockImplementation(
      async (_scope: unknown, _view: string, cursor?: string | null, limit?: number) => {
        requestedLimits.push(limit);
        if (cursor === "cursor-50") {
          return {
            items: [cards[50]!], live: [], next_cursor: null, remaining_count: 0,
            covered_operation_keys: [], view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
          };
        }
        return {
          items: cards.slice(0, 50), live: [], next_cursor: "cursor-50", remaining_count: 1,
          covered_operation_keys: [], view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
        };
      },
    );

    const view = render(
      <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
        isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Server card 50")).toBeInTheDocument();
    expect(screen.queryByText("Server card 51")).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId("feed-attention-show-more"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Server card 51")).toBeInTheDocument();

    requestedLimits.length = 0;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(screen.getByText("Server card 51")).toBeInTheDocument();
    expect(requestedLimits).toEqual([50, 1]);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("pins urgent actions above a collapsed-by-default waterfall Today card, expands categories with per-category Show more past 5 items, and supports minimized-by-default tap-to-expand rows", async () => {
  const urgentDoc = {
    id: "u".repeat(64), material_version: "1".repeat(64), intent: "information_request",
    agent: "drive", state: "pending", why: "Urgent price approval due in 2h", child_count: 1,
    needs_you: true, is_urgent: true, at: "2026-12-27T09:00:00Z",
    children: [{ source_id: "d1", operation_key: "document:d1", state: "pending" }],
    proof: { people_count: 1, scope: "drive", term_expires_at: "2026-12-28T09:00:00Z", history: [] },
  };
  const locationCard = {
    id: "l".repeat(64), material_version: "2".repeat(64), intent: "location_share",
    agent: "location", state: "pending", why: "Location request from Neelesh", child_count: 1,
    needs_you: true, is_urgent: false, at: "2026-12-27T08:00:00Z",
    children: [{ source_id: "l1", operation_key: "location:l1", state: "pending" }],
  };
  const connectCards = Array.from({ length: 6 }, (_, idx) => ({
    id: String(idx + 1).padStart(64, "c"), material_version: "3".repeat(64), intent: "review_connections",
    agent: "connections", state: "pending", why: `Connection request #${idx + 1}`, child_count: 1,
    needs_you: true, is_urgent: false, at: "2026-12-27T07:00:00Z",
    children: [{ source_id: `c${idx + 1}`, operation_key: `connection:c${idx + 1}`, state: "pending" }],
  }));
  mocks.attentionPage.mockResolvedValue({
    items: [urgentDoc, locationCard, ...connectCards], live: [], next_cursor: null, remaining_count: 0,
    covered_operation_keys: ["document:d1", "location:l1", ...connectCards.map(c => c.children[0]!.operation_key)],
    view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
  });

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );

  // Urgent section pinned on top without dropdown.
  expect(await screen.findByTestId("feed-attention-urgent-section")).toBeInTheDocument();
  expect(screen.getByText("Urgent price approval due in 2h")).toBeInTheDocument();

  // Today waterfall card has Location and Connect collapsed by default.
  expect(screen.getByText("Today")).toBeInTheDocument();
  const locGroup = screen.getByTestId("feed-attention-category-group-location");
  const connectGroup = screen.getByTestId("feed-attention-category-group-connections");
  expect(locGroup).toHaveAttribute("data-open", "false");
  expect(connectGroup).toHaveAttribute("data-open", "false");
  expect(screen.queryByTestId("feed-attention-category-body-location")).not.toBeInTheDocument();

  // Tapping Connect opens the waterfall showing first 5 items + "Show more · 1 more".
  fireEvent.click(within(connectGroup).getByRole("button", { name: /Connect/i }));
  expect(connectGroup).toHaveAttribute("data-open", "true");
  expect(screen.getByTestId("feed-attention-category-body-connections")).toBeInTheDocument();
  expect(screen.getByText("Connection request #5")).toBeInTheDocument();
  expect(screen.queryByText("Connection request #6")).not.toBeInTheDocument();

  const showMoreBtn = screen.getByTestId("feed-attention-category-show-more-connections");
  expect(showMoreBtn).toHaveTextContent("Show more · 1 more");
  fireEvent.click(showMoreBtn);
  expect(screen.getByText("Connection request #6")).toBeInTheDocument();
  expect(showMoreBtn).toHaveTextContent("Show less");

  // Rows start minimized; tapping Expand details opens the inline details panel without firing detail fetch.
  const rows = screen.getAllByTestId("feed-attention-row");
  expect(rows[0]).toHaveAttribute("data-expanded", "false");
  expect(screen.queryByTestId("feed-attention-expanded-panel")).not.toBeInTheDocument();

  fireEvent.click(screen.getAllByTestId("feed-attention-expand-toggle")[0]!);
  expect(rows[0]).toHaveAttribute("data-expanded", "true");
  expect(screen.getByTestId("feed-attention-expanded-panel")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "See full proof" })).toBeInTheDocument();

  // Tapping again collapses cleanly.
  fireEvent.click(screen.getAllByTestId("feed-attention-expand-toggle")[0]!);
  expect(rows[0]).toHaveAttribute("data-expanded", "false");
  expect(screen.queryByTestId("feed-attention-expanded-panel")).not.toBeInTheDocument();
  view.unmount();
});

it("auto-removes a seen informational notification from the visible list while keeping unresolved action items", async () => {
  const infoCard = {
    id: "i".repeat(64), material_version: "a".repeat(64), intent: "connect",
    agent: "connections", state: "accepted", why: "Jhumma accepted your request", child_count: 1,
    needs_you: false, protected: false, at: "2026-12-27T09:00:00Z", children: [],
  };
  mocks.attentionPage.mockResolvedValue({
    items: [infoCard], live: [], next_cursor: null, remaining_count: 0,
    covered_operation_keys: [], view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
  });
  mocks.attentionDetail.mockResolvedValue(infoCard);
  mocks.attentionFeedback.mockClear().mockResolvedValue(undefined);

  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );
  expect(await screen.findByText("Jhumma accepted your request")).toBeInTheDocument();

  // Opening an informational card marks it seen and immediately removes it from the list.
  fireEvent.click(screen.getByText("Jhumma accepted your request"));
  await waitFor(() => expect(mocks.attentionFeedback).toHaveBeenCalledWith(expect.anything(), "feed-user", infoCard, "seen"));
  await waitFor(() => expect(screen.queryByTestId("feed-attention-row")).not.toBeInTheDocument());
  view.unmount();
});

it("resets category expansion on owner switch, keeps summary aligned with Needs you, guards tab-switch seen races, and ignores malformed expires_at", async () => {
  let resolveSeen!: () => void;
  const sosCard = {
    id: "s".repeat(64), material_version: "1".repeat(64), intent: "location_emergency",
    agent: "location", state: "active", why: "Live emergency active", child_count: 1,
    needs_you: false, protected: true, at: "2026-12-27T09:00:00Z", children: [],
  };
  const infoCard = {
    id: "m".repeat(64), material_version: "2".repeat(64), intent: "connect",
    agent: "connections", state: "accepted", why: "Accepted update", child_count: 1,
    needs_you: false, protected: false, expires_at: "not-a-valid-date",
    at: "2026-12-27T08:00:00Z", children: [],
  };
  const mailCard = {
    id: "e".repeat(64), material_version: "3".repeat(64), intent: "information_request",
    agent: "mail", state: "pending", why: "Invoice needs approval", child_count: 1,
    needs_you: true, protected: false, at: "2026-12-27T07:00:00Z", children: [],
  };
  mocks.attentionPage.mockImplementation(async (_scope: unknown, requestedView: string) => {
    if (requestedView === "following") {
      return {
        items: [infoCard], live: [], next_cursor: null, remaining_count: 0,
        needs_you_count: 0, covered_operation_keys: [], view: "following", config: { snooze_days: 30, act_today_cap: 5 },
      };
    }
    return {
      items: [infoCard, mailCard], live: [sosCard], next_cursor: null, remaining_count: 0,
      needs_you_count: 1, covered_operation_keys: [], view: "for_you", config: { snooze_days: 30, act_today_cap: 5 },
    };
  });
  mocks.attentionDetail.mockResolvedValue(infoCard);
  mocks.attentionFeedback.mockClear().mockImplementationOnce(
    () => new Promise<void>(resolve => { resolveSeen = resolve; }),
  );

  const view = render(
    <FeedAttentionView owner="owner-a" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );

  // Summary matches Needs you (1 need you · 1 emergency) rather than inflating to 2 need you.
  const summary = await screen.findByTestId("feed-attention-summary");
  expect(summary).toHaveTextContent("1 need you · 1 emergency");

  // Mail group renders "Mail" (never falling back to "One").
  const mailGroup = screen.getByTestId("feed-attention-category-group-mail");
  expect(within(mailGroup).getByText("Mail")).toBeInTheDocument();
  expect(within(mailGroup).queryByText("One")).not.toBeInTheDocument();

  // Open Connect group, expand malformed-date item, and verify "Invalid Date" never renders.
  const connectGroup = screen.getByTestId("feed-attention-category-group-connections");
  fireEvent.click(within(connectGroup).getByRole("button", { name: /Connect/i }));
  expect(connectGroup).toHaveAttribute("data-open", "true");
  const expandButtons = within(connectGroup).getAllByTestId("feed-attention-expand-toggle");
  fireEvent.click(expandButtons[0]!);
  expect(screen.queryByText(/Invalid Date/i)).not.toBeInTheDocument();

  // Start opening informational card (triggers in-flight seen feedback), close detail, then switch to Following before seen resolves.
  fireEvent.click(within(connectGroup).getAllByText("Accepted update")[0]!);
  await waitFor(() => expect(mocks.attentionFeedback).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Following", hidden: true }));
  await waitFor(() => {
    expect(within(screen.getByTestId("feed-attention-row")).getByText("Accepted update")).toBeInTheDocument();
  });
  // Summary line is hidden on Following so it never contradicts visible updates with "All caught up".
  expect(screen.queryByTestId("feed-attention-summary")).not.toBeInTheDocument();

  await act(async () => {
    resolveSeen();
  });
  // Late seen completion from For you must NOT strip Following's visible row.
  expect(within(screen.getByTestId("feed-attention-row")).getByText("Accepted update")).toBeInTheDocument();

  // Switch back to For you, expand Connect, then switch owner -> category state resets to collapsed.
  fireEvent.click(screen.getByRole("button", { name: "Priority", hidden: true }));
  const connectForOwnerA = await screen.findByTestId("feed-attention-category-group-connections");
  fireEvent.click(within(connectForOwnerA).getByRole("button", { name: /Connect/i, hidden: true }));
  expect(connectForOwnerA).toHaveAttribute("data-open", "true");

  view.rerender(
    <FeedAttentionView owner="owner-b" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );
  await waitFor(() => {
    expect(screen.getByTestId("feed-attention-category-group-connections")).toHaveAttribute("data-open", "false");
  });
  view.unmount();
});

