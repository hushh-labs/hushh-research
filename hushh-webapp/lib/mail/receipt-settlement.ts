import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";
import { toMinorPreferDecimal } from "./receipt-money";

/** Only this closed verdict is saved. Quoted source text stays in the live response. */
export const OWNER_SETTLEMENTS = ["paid", "refunded", "paid_unpriced", "refunded_unpriced"] as const;
export type OwnerSettlement = typeof OWNER_SETTLEMENTS[number];

export function sourceSettlement(item: ReceiptListItem): OwnerSettlement | null {
  const proof = item.owner_settlement;
  if (!proof || !OWNER_SETTLEMENTS.includes(proof) ||
    (proof !== item.status && proof !== `${item.status}_unpriced`) ||
    item.attention_state === "needs_review") return null;
  // A normalized encrypted record has already passed the live source checks.
  if (item.source_kind === "gmail_device") return proof;
  if (item.source_kind !== "gmail_live" || !item.source_id || !item.gmail_message_id ||
    !item.source_evidence?.some(e => e.kind === "status" && e.text.trim())) return null;
  if (proof === "paid_unpriced" || proof === "refunded_unpriced") return proof;
  return item.amount_provenance && item.amount_provenance !== "thread" &&
    item.source_evidence.some(e => e.kind === "amount" && e.text.trim()) &&
    toMinorPreferDecimal(item.amount, item.amount_decimal, item.currency) !== null
    ? proof : `${proof}_unpriced`;
}

type Fact = {
  owner_settlement?: OwnerSettlement | null;
  amount?: number | string | null;
  amount_decimal?: string | null;
  currency?: string | null;
};

/** One display group can include an invoice, a receipt and shipping notices.
 * A payment with no price cannot confirm the amount on a different invoice. */
export function groupSettlement(
  facts: readonly Fact[],
  row: { amount: number | string | null; amountDecimal?: string | null; currency: string | null },
) {
  const verified = facts.filter(fact => fact.owner_settlement);
  const statuses = new Set(verified.map(fact => fact.owner_settlement!.split("_")[0]));
  const type = statuses.size === 1 ? statuses.values().next().value : null;
  const minor = toMinorPreferDecimal(typeof row.amount === "number" ? row.amount : null,
    typeof row.amount === "string" ? row.amount : row.amountDecimal, row.currency);
  const priced = verified.filter(f => f.owner_settlement === type);
  const amountConfirmed = minor !== null && priced.length > 0 && priced.every(f =>
    f.currency === row.currency &&
    toMinorPreferDecimal(typeof f.amount === "number" ? f.amount : null,
      typeof f.amount === "string" ? f.amount : f.amount_decimal, f.currency) === minor);
  return { paymentConfirmed: type === "paid", refundConfirmed: type === "refunded", amountConfirmed };
}
