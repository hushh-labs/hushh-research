import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { MailReceiptRecurring } from "@/components/gmail/mail-receipt-recurring";
import { useReceiptNotes, useReceiptRecurring } from "@/components/gmail/use-receipt-recurring";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { EMPTY_NOTES, withNote, type ReceiptNotes, type ReceiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import { findRecurring, type RecurringPayment } from "@/lib/mail/mail-receipt-recurring";
import { datedBill } from "@/lib/mail/mail-receipt-added";
import { MailInboxService } from "@/lib/services/mail-inbox-service";

const work: FollowupMailbox = { account: "work", connection: "work", address: "work@example.com" };
const home: FollowupMailbox = { account: "home", connection: "home", address: "home@example.com" };
const boxes = [work, home];
afterEach(() => { cleanup(); vi.useRealTimers(); });
const paidIn = (box: FollowupMailbox) => ({ key: "pattern:streambox|USD", payments: [{ box, money: { currency: "USD", minor: 999 } }] }) as unknown as RecurringPayment;

async function notes() {
  const kept = new Map<string, ReceiptNotes>(boxes.map(({ connection }) => [connection, EMPTY_NOTES]));
  const store = {
    read: vi.fn<ReceiptNoteStore["read"]>(async (box) => kept.get(box.connection)!),
    save: vi.fn<ReceiptNoteStore["save"]>(async (box, change) => { kept.set(box.connection, withNote(kept.get(box.connection)!, change)); }),
  };
  const { result } = renderHook(() => useReceiptNotes(boxes, true, store));
  await waitFor(() => expect(result.current.ready).toBe(true));
  return { result, store, kept };
}

it("puts a payment back after a newer one arrived in another mailbox", async () => {
  const { result, kept } = await notes();
  await act(() => result.current.setRecurring(paidIn(work), false));
  expect(result.current.hidden).toEqual(["pattern:streambox|USD"]);
  await act(() => result.current.setRecurring(paidIn(home), true));
  expect(result.current.hidden).toEqual([]);
  expect([...kept.values()].flatMap(({ hidden }) => hidden)).toEqual([]);
});

it("takes back only the change that was not saved", async () => {
  const { result, store } = await notes();
  let fail = (_: Error) => {};
  store.save.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  let first: Promise<unknown>;
  act(() => { first = result.current.change(work, { kind: "filed", thread: "one", on: true }).catch((error: Error) => error.message); });
  await act(() => result.current.change(work, { kind: "filed", thread: "two", on: true }));
  await act(async () => { fail(new Error("offline")); expect(await first).toBe("That didn’t save. Try again."); });
  const row = (thread_ref: string) => ({ box: work, shop: "Shop", thread_ref });
  expect([result.current.about(row("one")).filed, result.current.about(row("two")).filed]).toEqual([false, true]);
});

it("keeps a Google Play plan off the list, and its own date, once Google bills it", async () => {
  const at = (index: number) => new Date(Date.now() - (100 - index * 30) * 86_400_000).toISOString();
  const rows = ["Google Play", "Google Play", "Google Play", "Google"].map((shop, index) => ({
    source: `plan-${index}`, thread_ref: `plan-${index}`, shop, sender: shop, subject: "Your receipt", received_at: at(index),
    refund: false, amount: "1.99", currency: "USD", emails: 1, not_counted: null,
  }));
  vi.spyOn(MailInboxService, "receiptsSince").mockResolvedValue({ rows, net: [{ currency: "USD", amount: "7.96" }], counted: 4, not_counted: 0, partial: false } as never);
  const one = [work], none: never[] = [], answers = new Map() as never;
  type Props = { hidden: readonly string[]; bills: Parameters<typeof useReceiptRecurring>[4] };
  const { result, rerender } = renderHook(({ hidden, bills }: Props) => useReceiptRecurring(one, true, answers, hidden, bills), { initialProps: { hidden: none, bills: none } as Props });
  const listed = () => { const { state } = result.current; if (state.status !== "ready") throw new Error("not read"); return state; };
  await waitFor(() => expect(listed().found).toHaveLength(1));
  const plan = listed().found[0]!;
  const next = new Date(); next.setDate(next.getDate() + 9);
  const on = next.toISOString().slice(0, 10);
  const bill = datedBill({ ...plan, key: "pattern:google play|USD" }, on, undefined, new Date(), "bill");
  rerender({ hidden: none, bills: [{ bill, box: work }] });
  expect(listed().found[0]).toMatchObject({ nextOn: on, ownDate: true });
  rerender({ hidden: ["pattern:google play|USD"], bills: none });
  expect([listed().found.length, listed().removed.length]).toEqual([0, 1]);
});

it("asks the owner to say they paid only for payments, never for a refund", async () => {
  const { result } = await notes();
  const unclear = (refund: boolean) => ({ refund, not_counted: "amount" });
  const none = (rows: object[]) => <MailReceiptRecurring notes={result.current} box={work} currency="USD" onRetry={() => {}} onClose={() => {}}
    state={{ status: "ready", found: [], removed: [], reading: false, rows } as never} />;
  const { rerender } = render(none([unclear(true)]));
  expect(screen.getByRole("status").textContent).toBe("No repeating payments found in the past year of receipts.");
  rerender(none([unclear(true), unclear(false)]));
  expect(screen.getByRole("status")).toHaveTextContent("1 receipt isn’t counted as paid, so it wasn’t checked.");
});

it("asks about two payments a month apart, and keeps either answer", async () => {
  const { result: noted, kept } = await notes();
  const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = [at(34), at(3)].map((received_at, index) => ({ source: `plan-${index}`, thread_ref: `plan-${index}`, shop: "Alder Gold", sender: "Alder Gold", subject: "Plan installment", received_at,
    refund: false, amount: "5000.00", currency: "INR", emails: 1, not_counted: null }));
  vi.spyOn(MailInboxService, "receiptsSince").mockImplementation(async (box) => (box === work
    ? { rows, net: [{ currency: "INR", amount: "10000.00" }], counted: 2, not_counted: 0, partial: false }
    : { rows: [], net: [], counted: 0, not_counted: 0, partial: false }) as never);
  const answers = {};
  const { result, rerender } = renderHook(() => useReceiptRecurring(boxes, true, answers, noted.current.hidden, noted.current.bills));
  const listed = () => { rerender(); const { state } = result.current; if (state.status !== "ready") throw new Error("not read"); return [state.found.length, state.maybe.length, state.removed.length]; };
  await waitFor(() => expect(listed()).toEqual([0, 1, 0]));
  const page = () => <MailReceiptRecurring state={result.current.state} notes={noted.current} box={work} currency="INR" onRetry={() => {}} onClose={() => {}} />;
  const view = render(page());
  const press = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole("button", { name })); }); const now = listed(); view.rerender(page()); return now; };
  expect(screen.getByRole("list", { name: "May repeat" })).toHaveTextContent("Alder Gold");
  expect(screen.queryByText(/Monthly/)).toBeNull();
  expect(await press("No")).toEqual([0, 0, 1]);
  expect(await press("Undo, Alder Gold")).toEqual([0, 1, 0]);
  expect(await press("Yes, it repeats")).toEqual([1, 0, 0]);
  expect(screen.getByRole("list", { name: "Recurring payments" })).toHaveTextContent("Monthly");
  // It is kept as the owner's choice, and never as a cost of its own that would be counted beside the receipts.
  expect(kept.get("work")!.bills).toMatchObject([{ source: "detected", nextOnSource: "estimated", status: "tracking" }]);
});

it("shows what is due and worth a look, and keeps that the owner said it is fine", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 12) });
  const { result: noted, kept } = await notes();
  const now = new Date();
  const rows = [3, 2, 1, 0].flatMap((back) => ["Spotify", "Tidal"].map((shop) => {
    // A little under a month ago, so the next one is due in the coming days.
    const on = new Date(now.getFullYear(), now.getMonth() - back, now.getDate() - 24, 12);
    return { source: `${shop}-${back}`, thread_ref: `${shop}-${back}`, shop, sender: shop, subject: "Receipt", received_at: on.toISOString(), refund: false, emails: 1, not_counted: null, money: { currency: "USD", minor: 1000 }, box: home };
  }));
  const found = findRecurring({ rows } as never, now);
  const page = () => <MailReceiptRecurring state={{ status: "ready", found, maybe: [], removed: [], reading: false, rows } as never} notes={noted.current} box={work} currency="USD" onRetry={() => {}} onClose={() => {}} />;
  const view = render(page());
  const press = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole("button", { name })); }); view.rerender(page()); };
  expect(screen.getByRole("list", { name: "Due soon" }).children).toHaveLength(2);
  expect(screen.getByText("2 due in the next 14 days, about").nextSibling).toHaveTextContent("$20");
  expect(screen.getByRole("list", { name: "Worth a look" })).toHaveTextContent("You pay for 2 music services");
  await press("It’s fine");
  expect(screen.queryByRole("list", { name: "Worth a look" })).toBeNull();
  expect(kept.get("home")!.hidden).toHaveLength(1);
  await press("Undo, You pay for 2 music services");
  expect(screen.getByRole("list", { name: "Worth a look" })).toBeVisible();
  expect(kept.get("home")!.hidden).toEqual([]);
});

it("lists what a payment usually costs when the last covered a missed one", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 12) });
  const { result: noted } = await notes();
  const rows = ["07", "08", "09", "10", "12"].map((month, index) => ({ source: month, thread_ref: month, shop: "Streambox", sender: "Streambox", subject: "Receipt", received_at: `2026-${month}-03T15:00:00Z`,
    refund: false, emails: 1, not_counted: null, money: { currency: "USD", minor: index === 4 ? 3000 : 1500 }, box: work }));
  const found = findRecurring({ rows } as never, new Date());
  render(<MailReceiptRecurring state={{ status: "ready", found, maybe: [], removed: [], reading: false, rows } as never} notes={noted.current} box={work} currency="USD" onRetry={() => {}} onClose={() => {}} />);
  const list = screen.getByRole("list", { name: "Recurring payments" });
  expect(list).toHaveTextContent("$15");
  expect(list).not.toHaveTextContent("$30");
  fireEvent.click(list.querySelector("button")!);
  expect(screen.getByText("The last payment, $30, looks like it covered missed ones.")).toBeVisible();
});
