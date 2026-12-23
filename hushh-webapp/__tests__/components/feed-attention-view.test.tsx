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
import { FeedAttentionPreferences } from "@/components/feed/feed-attention-preferences";
import { attentionPreview } from "@/lib/feed/attention-preview";
import type { AttentionCase, AttentionPreferences } from "@/lib/services/feed-attention-service";
import { FeedPage } from "@/components/feed/feed-page";
const mocks = feedPageTestMocks();
import { CacheService } from "@/lib/services/cache-service";

beforeEach(() => {
  mocks.attentionPreferences.mockReset();
  mocks.attentionUpdatePreferences.mockReset();
  mocks.attentionDeletePreference.mockReset();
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

it("caps the composed preview, preserves protected blockers and deduplicates operation aliases", () => {
  const cases = Array.from({ length: 12 }, (_, index) => ({ id: `case-${index}`, protected: false }) as AttentionCase);
  const action = (id: string, operationKeys: string[] = [], protect = false) => ({ id, operationKey: id,
    operationKeys, protected: protect } as FeedActionable);
  const pending = [action("first", ["shared"]), action("second", ["shared"]),
    ...Array.from({ length: 20 }, (_, index) => action(`request-${index}`)), action("failed-run", [], true)];
  const preview = attentionPreview(cases, cases.slice(0, 3), pending, 7);
  expect(preview.needs.length + preview.actions.filter(item => !item.protected).length + preview.items.length).toBe(7);
  expect(preview.actions.some(item => item.id === "failed-run")).toBe(true);
  expect(preview.inventory.filter(item => item.operationKeys?.includes("shared"))).toHaveLength(1);
  expect(preview.inventory).toHaveLength(22);
  expect(preview.hiddenActions).toBeGreaterThan(0);
});

it("saves explicit notification preferences, paired local quiet hours and serialized optimistic changes", async () => {
  let stored: AttentionPreferences = { digest_times: ["09:00", "14:00", "19:00"],
    quiet_hours_start: null, quiet_hours_end: null, focus_mode: false, subagent_tiers: {},
    favourite_people: [], favourite_circles: [], muted: [], time_zone: "Asia/Kolkata",
    digest_enabled: false, digest_available: true };
  mocks.attentionPreferences.mockImplementation(async () => stored);
  mocks.attentionUpdatePreferences.mockImplementation(async (_scope, _owner, patch) => {
    stored = { ...stored, ...patch }; return stored;
  });
  const view = render(<FeedAttentionPreferences owner="feed-user" getToken={async () => "memory-only"}
    isCurrent={() => true} onChanged={async () => undefined} onDisabled={vi.fn()} />);
  const focus = await screen.findByRole("button", { name: "Focus mode" });
  expect(mocks.attentionUpdatePreferences).not.toHaveBeenCalled();
  fireEvent.click(focus);
  expect(focus).toHaveAttribute("aria-pressed", "true");
  expect(focus).toBeEnabled();
  fireEvent.click(focus);
  expect(focus).toHaveAttribute("aria-pressed", "false");
  await waitFor(() => expect(mocks.attentionUpdatePreferences).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save quiet hours" })).toBeEnabled());
  fireEvent.change(screen.getByLabelText("Quiet hours start"), { target: { value: "22:00" } });
  fireEvent.change(screen.getByLabelText("Quiet hours end"), { target: { value: "22:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save quiet hours" }));
  expect(screen.getByRole("alert")).toHaveTextContent("different start and end");
  expect(mocks.attentionUpdatePreferences).toHaveBeenCalledTimes(2);
  fireEvent.change(screen.getByLabelText("Quiet hours end"), { target: { value: "07:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save quiet hours" }));
  await waitFor(() => expect(mocks.attentionUpdatePreferences).toHaveBeenCalledWith(expect.anything(), "feed-user",
    { quiet_hours_start: "22:00", quiet_hours_end: "07:00", time_zone: "Asia/Kolkata" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Scheduled summaries" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Scheduled summaries" }));
  await waitFor(() => expect(mocks.attentionUpdatePreferences).toHaveBeenCalledWith(expect.anything(), "feed-user",
    { digest_enabled: true, time_zone: "Asia/Kolkata" }));
  view.unmount();
});

it.each([
  { start: "22:00", end: "07:00", expectedZone: "UTC" },
  { start: null, end: null, expectedZone: "Asia/Kolkata" },
])("preserves the effective zone for legacy quiet hours ($start to $end)", async ({ start, end, expectedZone }) => {
  const originalOptions = new Intl.DateTimeFormat().resolvedOptions();
  const deviceZone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
    .mockReturnValue({ ...originalOptions, timeZone: "Asia/Kolkata" });
  mocks.attentionPreferences.mockResolvedValue({ digest_times: ["09:00"],
    quiet_hours_start: start, quiet_hours_end: end, focus_mode: false, subagent_tiers: {},
    favourite_people: [], favourite_circles: [], muted: [], time_zone: null,
    digest_enabled: false, digest_available: true });
  const view = render(<FeedAttentionPreferences owner="feed-user" getToken={async () => "memory-only"}
    isCurrent={() => true} onChanged={async () => undefined} onDisabled={vi.fn()} />);
  try {
    await screen.findByRole("button", { name: "Focus mode" });
    expect(screen.getByLabelText("Feed time zone")).toHaveValue(expectedZone);
    expect(screen.getByLabelText("Quiet hours start")).toHaveValue(start ?? "");
    expect(screen.getByLabelText("Quiet hours end")).toHaveValue(end ?? "");
    expect(mocks.attentionUpdatePreferences).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    deviceZone.mockRestore();
  }
});

it("does not render a retired owner's late preference response", async () => {
  let finish!: (value: AttentionPreferences) => void;
  let current = true;
  mocks.attentionPreferences.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const view = render(<FeedAttentionPreferences owner="feed-user" getToken={async () => "memory-only"}
    isCurrent={() => current} onChanged={async () => undefined} onDisabled={vi.fn()} />);
  await waitFor(() => expect(mocks.attentionPreferences).toHaveBeenCalled());
  current = false;
  await act(async () => finish({ digest_times: ["09:00"], quiet_hours_start: null,
    quiet_hours_end: null, focus_mode: true, subagent_tiers: {}, favourite_people: [], favourite_circles: [], muted: [] }));
  expect(screen.queryByRole("button", { name: "Focus mode" })).not.toBeInTheDocument();
  view.unmount();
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
  expect(screen.getByTestId("feed-attention-needs-you")).toBeInTheDocument();
  // Deduplicated: pricedCase renders once inside Needs you, not duplicated below.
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

it("renders quiet weekly seller earnings digest when present and omits it on zero-state", async () => {
  mocks.attentionPage.mockResolvedValue({
    items: [], live: [], needs_you_preview: [], needs_you_count: 0, overflow_count: 0,
    unread_count: 0, covered_operation_keys: [], view: "for_you", config: { snooze_days: 30 },
    seller_digest: { subscriber_count: 3, earned_cents: 2733, scopes: ["drive"], window_days: 7 },
  });
  const view = render(
    <FeedAttentionView owner="feed-user" active getToken={async () => "memory-only"}
      isCurrent={() => true} actions={[]} onOpen={vi.fn()} onDisabled={vi.fn()} />
  );
  const digest = await screen.findByTestId("feed-attention-seller-digest");
  expect(digest).toHaveTextContent("3 people accessed Drive this week");
  expect(digest).toHaveTextContent("$27.33 earned");
  view.unmount();
});
