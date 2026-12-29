import { describe, expect, it } from "vitest";
import { assertReceiptMemoryBudget, receiptMemoryForChat, safeAffinityLabel, safeReceiptPreference } from "@/lib/mail/receipt-lightweight-memory";
import { shouldSkipPkmAgentContextKey, shouldSkipPkmMemoryKey } from "@/lib/pkm/pkm-memory-cards";

const memory = {
  _canonical_index: { transactions: [{ merchant: "Amazon", amount: 12.1, identifiers: [{ kind: "order", value: "ORDER-1" }], detail: "OLD_SOURCE_PASSAGE" }] },
  readable_summary: { text: "OLD_PRIVATE_DETAIL USD 12.10" },
  observed_facts: { recent_highlights: [{ merchant_label: "Amazon", amount: 12.1, currency: "USD", body: "RAW_BODY" }] },
  inferred_preferences: { preference_signals: ["Prefers reusable packaging", "Paid €54.60 on 12/08/2026", "PNR ABC123"] },
};

describe("saved receipt memory", () => {
  it("never traverses legacy detail in a routine Chat projection and measures a UTF-8 budget", () => {
    const packet = receiptMemoryForChat(memory);
    expect(JSON.stringify(packet)).not.toMatch(/OLD_|RAW_|12.10|ORDER-|canonical_index|recent_highlights/);
    expect(safeReceiptPreference("Paid €54.60 on 12/08/2026")).toBe(false);
    expect(safeReceiptPreference("PNR ABC123")).toBe(false);
    expect(safeAffinityLabel("Amazon order ABC123")).toBe(false);
    expect(safeAffinityLabel("Amazon October 4 2026")).toBe(false);
    expect(safeAffinityLabel("7 Eleven")).toBe(true);
    expect(receiptMemoryForChat({ observed_facts: { merchant_affinity: ["Amazon order ABC123", "Amazon October 4 2026"].map(merchant_label => ({ merchant_label, purchase_count: 1 })) } })).toMatchObject({ merchant_affinity: [] });
    expect(() => assertReceiptMemoryBudget("界".repeat(5460))).not.toThrow();
    expect(() => assertReceiptMemoryBudget("界".repeat(5462))).toThrow(/16 KiB/);
  });

  it("keeps the saved index out of One's prompt packet and Memory cards by its private spelling", () => {
    expect(shouldSkipPkmAgentContextKey("_canonical_index")).toBe(true);
    expect(shouldSkipPkmMemoryKey("_canonical_index")).toBe(true);
    // Negative control: without the underscore the same branch would flood the packet.
    expect(shouldSkipPkmAgentContextKey("canonical_index")).toBe(false);
  });
});
