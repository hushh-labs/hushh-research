import { describe, expect, it } from "vitest";

import { receiptSyncStatus } from "@/components/gmail/receipt-sync-toolbar";
import type { ReceiptProgress } from "@/lib/services/mail-receipt-resource-service";

const reading = (checked: number, found: number) =>
  receiptSyncStatus({
    snapshot: null,
    refreshing: true,
    progress: { phase: "reading", checked, found } as ReceiptProgress,
    error: null,
    disabled: false,
  });

describe("receipt sync status while reading", () => {
  it("counts in the plural", () => {
    expect(reading(6, 3)).toBe("6 mail messages checked · 3 receipts found");
  });

  it("says one receipt, not 1 receipts", () => {
    expect(reading(6, 1)).toBe("6 mail messages checked · 1 receipt found");
    expect(reading(1, 0)).toBe("1 mail message checked · 0 receipts found");
  });
});
