import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SubscriptionRecords } from "../subscription-records";
import { apiJson } from "@/lib/services/api-client";

const session = vi.hoisted(() => ({ capture: () => () => true }));
vi.mock("@/components/consent/use-commerce-session", () => ({ useCommerceSession: () => session }));
vi.mock("@/lib/cache/use-sealed-display", () => ({ useUnlockedDisplay: (_owner: string, _key: string, live: unknown) => live }));
vi.mock("@/lib/services/api-client", () => ({ apiJson: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const api = vi.mocked(apiJson);
const sub = { subscription_id: "s1", consent_request_id: "r1", subscriber_id: "Buyer One", piece_ref: "Budget", scope: "shopping", cadence: "monthly", price_amount_cents: 100, price_currency: "USD", term_ends_at: "2027-03-01", status: "active" };
const row = { subscription: sub, flows: [], next_flow_cursor: null };
const props = { ownerId: "owner", token: "grant" };
it("loads on entry, paginates and preserves verified records on a failed refresh", async () => {
  api.mockResolvedValueOnce({ report: [row], next_cursor: "s1" });
  const { rerender } = render(<SubscriptionRecords {...props} active={false} />);
  expect(api).not.toHaveBeenCalled();
  rerender(<SubscriptionRecords {...props} active />);
  const first = await screen.findByText("Buyer One · active");
  expect(api.mock.calls[0][0]).toBe("/api/one/shopping/subscriptions?limit=20");
  api.mockResolvedValueOnce({ report: [{...row, subscription:{...sub, subscription_id:"s2", subscriber_id:"Buyer Two"}}], next_cursor:null });
  fireEvent.click(screen.getByRole("button", {name:"Show more"}));
  expect(await screen.findByText("Buyer Two · active")).toBeInTheDocument();
  expect(api.mock.calls[1][0]).toBe("/api/one/shopping/subscriptions?limit=20&cursor=s1");
  api.mockRejectedValueOnce(new Error("offline"));
  fireEvent.click(screen.getByRole("button", {name:"Refresh records"}));
  expect(await screen.findByText(/Showing the last check/)).toBeVisible();
  fireEvent.click(first);
  expect(screen.getAllByText("Stop subscription")[0].closest("button")).toBeDisabled();
});
it("requires explicit confirmation and displays an authoritative stop", async () => {
  api.mockResolvedValueOnce({ report: [row], next_cursor: null });
  render(<SubscriptionRecords {...props} active />);
  fireEvent.click(await screen.findByText("Buyer One · active"));
  fireEvent.click(screen.getByText("Stop subscription"));
  expect(api).toHaveBeenCalledTimes(1);
  api.mockResolvedValueOnce({ subscription: {...sub,status:"revoked"}, backing_grant: {message:"Access removed."} });
  fireEvent.click(screen.getByRole("button", {name:"Confirm stop"}));
  expect(await screen.findByText("Buyer One · revoked")).toBeVisible();
  expect(api.mock.calls[1][0]).toBe("/api/one/shopping/subscriptions/s1/stop");
  expect(api.mock.calls[1][1]).toMatchObject({method:"POST", headers:{Authorization:"Bearer grant"}});
});

it("replays opened sparse pages and flow history atomically without remounting the open subscription", async () => {
  const nextRow = {...row, subscription:{...sub, subscription_id:"s2", subscriber_id:"Buyer Two"}, next_flow_cursor:40};
  const first = { report: [], next_cursor: "first" };
  const second = { report:[nextRow], next_cursor:null };
  const event = {event_id:31, when:"2026-12-25", to_whom:"Buyer Two", what:{piece_ref:"Reading", scope:"scope"}, under_grant:"grant"};
  api.mockResolvedValueOnce(first);
  render(<SubscriptionRecords {...props} active />);
  api.mockResolvedValueOnce(second);
  fireEvent.click(await screen.findByRole("button", {name:"Show more"}));
  const summary = await screen.findByText("Buyer Two · active");
  const details = summary.closest("details")!;
  fireEvent.click(summary);
  const history = screen.getByText("Access history").closest("details")!;
  fireEvent.click(screen.getByText("Access history"));
  api.mockResolvedValueOnce({flows:[], next_cursor:65});
  fireEvent.click(await screen.findByRole("button", {name:"Show more"}));
  await vi.waitFor(() => expect(api.mock.calls.at(-1)?.[0]).toContain("cursor=40"));
  api.mockResolvedValueOnce({flows:[event], next_cursor:null});
  await vi.waitFor(() => expect(screen.getByRole("button", {name:"Show more"})).toBeEnabled());
  fireEvent.click(screen.getByRole("button", {name:"Show more"}));
  expect(await screen.findByText("Reading · Buyer Two")).toBeVisible();
  api.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
     .mockResolvedValueOnce({flows:[],next_cursor:65}).mockResolvedValueOnce({flows:[{...event, what:{...event.what,piece_ref:"Updated"}}],next_cursor:null});
  fireEvent.click(screen.getByRole("button", {name:"Refresh records"}));
  expect(await screen.findByText("Updated · Buyer Two")).toBeVisible();
  expect(summary.closest("details")).toBe(details);
  expect(history.open && details.open).toBe(true);
  expect(api.mock.calls.slice(-4).map(call => call[0])).toEqual([
    "/api/one/shopping/subscriptions?limit=20", "/api/one/shopping/subscriptions?limit=20&cursor=first",
    "/api/one/shopping/subscriptions/s2/flows?cursor=40&limit=20", "/api/one/shopping/subscriptions/s2/flows?cursor=65&limit=20",
  ]);
  expect(api.mock.calls.every(call => call[1]?.isEffectCurrent?.())).toBe(true);
});

it("invalidates queued read and stop dispatches when the view or token changes", async () => {
  api.mockResolvedValueOnce({report:[row],next_cursor:null});
  const screenView = render(<SubscriptionRecords {...props} active />);
  fireEvent.click(await screen.findByText("Buyer One · active"));
  fireEvent.click(screen.getByText("Stop subscription"));
  let dispatch = 0;
  let resume!: () => void;
  api.mockImplementationOnce(async (_path, options) => {
    await new Promise<void>(resolve => {resume = resolve;});
    if (options?.isEffectCurrent?.()) dispatch++;
    throw new Error("retired session");
  });
  fireEvent.click(screen.getByRole("button", { name:"Confirm stop" }));
  const [read, stop] = api.mock.calls;
  expect(stop![1]?.isEffectCurrent?.()).toBe(true);
  screenView.rerender(<SubscriptionRecords {...props} token="renewed" active={false} />);
  expect(read![1]?.isEffectCurrent?.()).toBe(false);
  expect(stop![1]?.isEffectCurrent?.()).toBe(false);
  resume();
  await Promise.resolve();
  expect(dispatch).toBe(0);
});

it("revalidates when a hidden sharing pane reopens before a pending old read finishes", async () => {
  let settle!: (value: unknown) => void;
  api.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
  const pane = render(<SubscriptionRecords {...props} active />);
  await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  pane.rerender(<SubscriptionRecords {...props} active={false} />);
  api.mockResolvedValueOnce({report:[row],next_cursor:null});
  pane.rerender(<SubscriptionRecords {...props} active />);
  expect(await screen.findByText("Buyer One · active")).toBeVisible();
  expect(api.mock.calls[0]![1]?.isEffectCurrent?.()).toBe(false);
  expect(api.mock.calls[1]![1]?.isEffectCurrent?.()).toBe(true);
  settle({report:[],next_cursor:null});
  await Promise.resolve();
  expect(screen.getByText("Buyer One · active")).toBeVisible();
});
