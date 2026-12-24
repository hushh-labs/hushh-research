import { Check, ChevronDown } from "@/components/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { MonthReceipt } from "@/lib/mail/mail-receipt-month";
import { RECEIPT_CATEGORIES } from "@/lib/mail/mail-receipt-notes";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import type { ReceiptNotesState } from "./use-receipt-recurring";
import styles from "./mail-inbox.module.css";
import search from "./mail-search.module.css";
import workspace from "./mail-workspace.module.css";

/** Under an opened receipt: what kind of purchase it is, and whether the owner is done with it. */
export function MailReceiptActions({ row, notes }: { row: Pick<MonthReceipt, "box" | "shop" | "sender" | "thread_ref">; notes: ReceiptNotesState }) {
  const { category, filed, own } = notes.about(row);
  const shop = row.shop || row.sender;
  if (!notes.ready || !shop) return null;
  const save = (change: Parameters<ReceiptNotesState["change"]>[1]) => void notes.change(row.box, change).catch((error: Error) => toast.error(error.message));
  const offered = [...RECEIPT_CATEGORIES, ...own.filter(({ label }) => !RECEIPT_CATEGORIES.some((each) => each.label === label)).map(({ label, icon_hint }) => ({ label, icon: icon_hint }))];
  return (
    <div role="group" aria-label="Receipt" className={`${search.filters} ${styles.receiptActions}`}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" data-on={category ? "" : undefined} aria-label={category ? `Category: ${category}. Change` : "Choose a category"}><span>{category ?? "Category"}</span><ChevronDown aria-hidden="true" /></button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={6} aria-label={`Category for everything from ${shop}`} className={`${workspace.typography} ${workspace.portal} ${search.times}`}>
          {offered.map(({ label, icon }) => (
            <DropdownMenuItem key={label} aria-current={label === category || undefined} onSelect={() => save({ kind: "category", shop: row.shop, category: label, icon })}>
              <span className="flex-1">{label}</span>{label === category ? <Check aria-hidden="true" className="size-4" /> : null}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <button type="button" aria-pressed={filed} onClick={() => save({ kind: "filed", thread: row.thread_ref, on: !filed })}>{filed ? <Check aria-hidden="true" /> : null}<span>{filed ? "Filed" : "File"}</span></button>
    </div>
  );
}
