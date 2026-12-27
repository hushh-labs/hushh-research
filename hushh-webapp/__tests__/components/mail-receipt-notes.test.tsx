import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { MailReceiptRecurring } from "@/components/gmail/mail-receipt-recurring";
import { useReceiptNotes, useReceiptRecurring } from "@/components/gmail/use-receipt-recurring";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { EMPTY_NOTES, withNote, type ReceiptNotes, type ReceiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import type { RecurringPayment } from "@/lib/mail/mail-receipt-recurring";
import { datedBill } from "@/lib/mail/mail-receipt-added";
import { MailInboxService } from "@/lib/services/mail-inbox-service";

const work: FollowupMailbox = { account: "work", connection: "work", address: "work@example.com" };
const home: FollowupMailbox = { account: "home", connection: "home", address: "home@example.com" };
const boxes = [work, home];
afterEach(cleanup);
const paidIn = (box: FollowupMailbox) => ({ key: "pattern:streambox|USD", payments: [{ box }] }) as unknown as RecurringPayment;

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
