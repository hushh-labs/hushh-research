import { describe, expect, it } from "vitest";

import { evaluatePriceRise, exceedsRise, priceRiseSentence, risePercent } from "@/lib/mail/receipt-price-rise";
import { emptyTrackingDoc, setReceiptFiled, validateTrackingDoc } from "@/lib/mail/receipt-tracking";

const point = (month: number, minor: number) => ({ at: new Date(2026, month - 1, 26), minor, receiptKey: `k${month}`, label: "Electricity" });

describe("price-rise rule", () => {
  const NOW = new Date(2026, 11, 10);
  it("holds only strictly above 20% of the middle of the last three paid bills", () => {
    const history = [point(7, 142000), point(8, 147000), point(9, 178000)];
    expect(exceedsRise(176400, 147000)).toBe(false); // exactly +20%
    expect(exceedsRise(176401, 147000)).toBe(true);
    const flagged = evaluatePriceRise([...history, point(11, 195000)], "INR", NOW);
    expect([flagged?.baselineMinor, flagged?.percent, flagged?.basis]).toEqual([147000, "32.7", "median_last_three"]);
    expect(flagged?.evidence.map((item) => item.ref)).toEqual(["k11", "k9", "k8", "k7"]);
    expect(evaluatePriceRise([...history, point(11, 176400)], "INR", NOW)).toBeNull();
    expect(risePercent(176400, 147000)).toBe("20.0");
  });
  it("calls a bill that never changed the usual amount, never an agreed price, and invents no baseline from short history", () => {
    const same = [point(6, 79900), point(7, 79900), point(8, 79900)];
    expect(evaluatePriceRise([...same, point(9, 95880)], "INR", new Date(2026, 8, 30))).toBeNull();
    const rise = evaluatePriceRise([...same, point(9, 95881)], "INR", new Date(2026, 8, 30));
    expect(rise?.basis).toBe("median_last_three");
    expect(rise && priceRiseSentence("Wi-Fi", rise)).toBe("Wi-Fi is ₹958.81, up 20.0% from your usual ₹799.");
    expect(evaluatePriceRise([point(7, 100), point(8, 100), point(9, 500)], "INR", new Date(2026, 8, 30))).toBeNull();
    expect(evaluatePriceRise([...same, point(9, 500000)], "INR", new Date(2027, 5, 1))).toBeNull(); // too old to be news
  });
  it("treats three rent receipts of ₹4,000 then ₹5,000 as 25% above the usual rent, and ₹4,800 as exactly 20%", () => {
    const rent = [point(6, 400000), point(7, 400000), point(8, 400000)];
    const flagged = evaluatePriceRise([...rent, point(9, 500000)], "INR", new Date(2026, 8, 30));
    expect([flagged?.baselineMinor, flagged?.percent, flagged?.basis]).toEqual([400000, "25.0", "median_last_three"]);
    expect(flagged && priceRiseSentence("Rent", flagged)).toBe("Rent is ₹5,000, up 25.0% from your usual ₹4,000.");
    expect(evaluatePriceRise([...rent, point(9, 480000)], "INR", new Date(2026, 8, 30))).toBeNull(); // exactly +20%
    expect(evaluatePriceRise([...rent, point(9, 480001)], "INR", new Date(2026, 8, 30))?.percent).toBe("20.0");
  });
});

describe("tracking choices", () => {
  it("refuses data it does not recognise instead of trusting it", () => {
    expect(() => validateTrackingDoc({ ...emptyTrackingDoc("b"), bills: [{ id: 1 }] })).toThrow();
    expect(() => validateTrackingDoc({ ...emptyTrackingDoc("b"), schema: "other" })).toThrow();
    expect(validateTrackingDoc(emptyTrackingDoc("b")).bills).toEqual([]);
  });
});

describe("filing a receipt", () => {
  it("keeps filing stable on retries and can unfile after consolidation", () => {
    const row = { primaryReceiptKey: "source-1", sourceReceiptKeys: ["source-1"] };
    const filed = setReceiptFiled(emptyTrackingDoc("mail-a"), row, true);
    expect(setReceiptFiled(filed, row, true)).toBe(filed);
    expect(setReceiptFiled(filed, { primaryReceiptKey: "new", sourceReceiptKeys: ["new", "source-1"] }, false).filed).toEqual([]);
  });
});
