import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { useReceiptNotes } from "@/components/gmail/use-receipt-recurring";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { EMPTY_NOTES, withNote, type ReceiptNotes, type ReceiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import type { RecurringPayment } from "@/lib/mail/mail-receipt-recurring";

const work: FollowupMailbox = { account: "work", connection: "work", address: "work@example.com" };
const home: FollowupMailbox = { account: "home", connection: "home", address: "home@example.com" };
const boxes = [work, home];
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
