import type { FollowupMailbox } from "./mail-followup-model";
import type { MonthReceipt } from "./mail-receipt-month";
import { loadReceiptPreferencesWithRevision, resolveCategoryOverride, saveReceiptPreferencesWithRevision, upsertReceiptCategoryOverride, type ReceiptPreferencesV1 } from "./receipt-preferences";
import type { ReceiptIconHint } from "./receipt-category-contract";
import type { ReceiptStoreSession } from "./receipt-store";
import { loadTracking, saveTracking, setReceiptFiled, type ReceiptTrackingDoc, type TrackedBill } from "./receipt-tracking";
import { DurableResourceError } from "@/lib/services/durable-resource-error";

/**
 * What the owner says about their receipts: a shop's category, that a receipt is filed, and that a payment is
 * not recurring. It is kept in the same encrypted records as before, one set for each mailbox, so earlier
 * choices still hold.
 */
export type ReceiptNotes = { hidden: readonly string[]; filed: readonly string[]; categories: ReceiptPreferencesV1 | null; /** Costs the owner added, and dates they changed. */ bills: readonly TrackedBill[] };
export type ReceiptNoteChange =
  | { kind: "hidden"; key: string; on: boolean }
  | { kind: "filed"; thread: string; on: boolean }
  | { kind: "bill"; bill: TrackedBill }
  | { kind: "category"; shop: string; category: string; icon: ReceiptIconHint };
export type ReceiptNoteStore = {
  read: (box: FollowupMailbox) => Promise<ReceiptNotes>;
  save: (box: FollowupMailbox, change: ReceiptNoteChange) => Promise<void>;
};

/** The categories offered. One the owner made earlier is offered beside them. */
export const RECEIPT_CATEGORIES: readonly { label: string; icon: ReceiptIconHint }[] = [
  { label: "Shopping", icon: "shopping" }, { label: "Food", icon: "food" }, { label: "Travel", icon: "travel" },
  { label: "Transport", icon: "transport" }, { label: "Bills", icon: "bills" }, { label: "Subscriptions", icon: "software" },
  { label: "Health", icon: "health" }, { label: "Home", icon: "home" }, { label: "Work", icon: "services" },
];

export const EMPTY_NOTES: ReceiptNotes = { hidden: [], filed: [], categories: null, bills: [] };

const withBill = (bills: readonly TrackedBill[], bill: TrackedBill) => (bills.some(({ id }) => id === bill.id) ? bills.map((held) => (held.id === bill.id ? bill : held)) : [...bills, bill]);

/** The notes with one change in them, as the record will hold it. */
export function withNote(notes: ReceiptNotes, change: ReceiptNoteChange): ReceiptNotes {
  if (change.kind === "category") return { ...notes, categories: upsertReceiptCategoryOverride(notes.categories, { scope: "merchant", merchantName: change.shop, category: change.category, iconHint: change.icon }) };
  if (change.kind === "bill") return { ...notes, bills: withBill(notes.bills, change.bill) };
  const [list, item] = change.kind === "hidden" ? ["hidden", change.key] as const : ["filed", change.thread] as const;
  const rest = notes[list].filter((held) => held !== item);
  return { ...notes, [list]: change.on ? [...rest, item] : rest };
}

export const categoryOf = (notes: ReceiptNotes, row: Pick<MonthReceipt, "shop">) => resolveCategoryOverride(notes.categories, { merchantName: row.shop })?.category ?? null;
export const isFiled = (notes: ReceiptNotes, row: Pick<MonthReceipt, "thread_ref">) => notes.filed.includes(row.thread_ref);

function changed(doc: ReceiptTrackingDoc, change: Exclude<ReceiptNoteChange, { kind: "category" }>): ReceiptTrackingDoc {
  if (change.kind === "filed") return setReceiptFiled(doc, { primaryReceiptKey: change.thread, sourceReceiptKeys: [change.thread] }, change.on);
  if (change.kind === "bill") return { ...doc, bills: withBill(doc.bills, change.bill) };
  const rest = doc.hiddenPatterns.filter((key) => key !== change.key);
  return { ...doc, hiddenPatterns: change.on ? [...rest, change.key].slice(-200) : rest };
}

export function receiptNoteStore(session: ReceiptStoreSession): ReceiptNoteStore {
  const mailbox = (box: FollowupMailbox) => ({ accountId: box.account, credentialId: box.connection });
  // One at a time, so two quick choices do not race each other.
  let last: Promise<unknown> = Promise.resolve();
  const save = async (box: FollowupMailbox, change: ReceiptNoteChange, tries = 3): Promise<void> => {
    if (change.kind === "category") {
      const held = await loadReceiptPreferencesWithRevision(session, box.account, { privateMailbox: mailbox(box) });
      await saveReceiptPreferencesWithRevision(session, box.account, withNote({ ...EMPTY_NOTES, categories: held.prefs }, change).categories!, { privateMailbox: mailbox(box), expectedRevision: held.revision, previous: held.prefs });
      return;
    }
    const { doc, version } = await loadTracking(session, box.account, mailbox(box));
    try {
      await saveTracking(session, box.account, changed(doc, change), version, mailbox(box));
    } catch (error) {
      // Another device chose in between. Its choice is read first, then this one is added.
      if (tries > 1 && error instanceof DurableResourceError && error.code === "stale_version") return save(box, change, tries - 1);
      throw error;
    }
  };
  return {
    read: async (box) => {
      await last;
      const [{ doc }, { prefs }] = await Promise.all([
        loadTracking(session, box.account, mailbox(box)),
        loadReceiptPreferencesWithRevision(session, box.account, { privateMailbox: mailbox(box) }),
      ]);
      return { hidden: doc.hiddenPatterns, filed: doc.filed ?? [], categories: prefs, bills: doc.bills };
    },
    save: (box, change) => {
      const saving = last.then(() => save(box, change));
      last = saving.catch(() => undefined);
      return saving;
    },
  };
}
