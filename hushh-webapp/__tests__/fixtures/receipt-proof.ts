import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";

/** Simulate the live service's source-backed verdict, including missing prices. */
export function settledReceipt(amount: string | null, status: ReceiptListItem["status"] = "paid") {
  const kind = status === "refunded" ? "refunded" : "paid";
  const text = [kind === "paid" ? "You paid" : "Your purchase was refunded", amount].join(" ").trim();
  return {
    ...amount ? { amount_provenance: "email_body" as const } : {},
    owner_settlement: amount ? kind : `${kind}_unpriced` as const,
    source_evidence: [
      { kind: "status" as const, text },
      ...(amount ? [{ kind: "amount" as const, text }] : []),
    ],
  } satisfies Partial<ReceiptListItem>;
}
