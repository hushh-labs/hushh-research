import { feedPageTestMocks } from "./fixtures/feed-page-setup";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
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
  const execute = vi.fn().mockResolvedValue(undefined);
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
