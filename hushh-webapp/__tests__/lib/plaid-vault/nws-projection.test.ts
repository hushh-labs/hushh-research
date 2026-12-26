import { describe, expect, it } from "vitest";
import { applySnapshot, removeConnection } from "@/lib/finance/plaid-vault/projection";
import { readFinancialNws } from "@/lib/finance/plaid-vault/nws-financial-report";
import { FIRST_PLATYPUS, firstPlatypusSnapshot, NOW } from "./fixtures";
import { link, linkedFirstPlatypus } from "./projection-fixture";

describe("owner net worth score projection", () => {
  it("uses committed records for the score and drops it when the final Item is removed", () => {
    const { snapshot, financial } = linkedFirstPlatypus();
    const report = readFinancialNws(financial);
    expect(report?.score).toEqual(expect.any(Number));
    expect(JSON.stringify(report)).not.toContain("access-sandbox");
    expect(readFinancialNws(applySnapshot(financial, "item_fp_a", {
      ...snapshot, item: { ...snapshot.item, error: { code: "ITEM_LOGIN_REQUIRED", message: "Reconnect" } },
    }, NOW))).toEqual(report);
    expect(readFinancialNws(removeConnection(financial, "item_fp_a", NOW))).toBeNull();
  });

  it("counts a certificate of deposit toward net worth and excludes it from liquid cash", () => {
    const itemId = "item_fp_a";
    const snapshot = firstPlatypusSnapshot(itemId, "fpa");
    const linked = link(null, itemId, FIRST_PLATYPUS);
    const checking = snapshot.accounts.find(account => account.subtype === "checking")!;
    const cd = snapshot.accounts.find(account => account.subtype === "cd")!;
    const charge = snapshot.transactions?.added?.find(transaction =>
      transaction.date === "2026-09-03" && transaction.personal_finance_category?.primary === "LOAN_PAYMENTS",
    )!;
    const project = (accounts: typeof snapshot.accounts) => readFinancialNws(applySnapshot(linked, itemId, {
      ...snapshot,
      accounts,
      transactions: {
        added: [{ ...charge, account_id: checking.account_id }],
        modified: [],
        removed: [],
        next_cursor: "complete",
        pages: 1,
        has_more: false,
        transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
      },
    }, NOW));
    const checkingOnly = project([checking]);
    const withCd = project([checking, { ...cd, balances: { ...cd.balances, current: 100_000 } }]);
    const runway = checkingOnly?.factors.find(factor => factor.factor === "liquidity_runway");

    expect(runway?.normalizedScore).toBeGreaterThan(0);
    expect(runway?.normalizedScore).toBeLessThan(1);
    expect(withCd?.factors.find(factor => factor.factor === "liquidity_runway")).toEqual(runway);
    expect(withCd?.netWorth).toBe(100_110);
    expect(withCd?.coverageReasons).not.toContain("cash_only_coverage");
  });

  it("preserves verbatim nws_report and stale-date flags inside buildInPodPortfolioMirrorSummary without token leakage", async () => {
    const { buildInPodPortfolioMirrorSummary } = await import("@/lib/finance/portfolio-chat-context");
    const { financial } = linkedFirstPlatypus();
    const report = readFinancialNws(financial);
    expect(report).not.toBeNull();

    const mirror = buildInPodPortfolioMirrorSummary(
      {
        userId: "owner-1",
        activeSource: "statement",
        activeStatementSnapshotId: "snap-2021",
        statementSnapshots: [
          {
            id: "snap-2021",
            fileName: "schwab-2021.pdf",
            label: "Schwab 2021",
            statementPeriodEnd: "2021-10-31",
          },
        ],
        activePortfolio: {
          account_info: { currency: "USD", statement_period_end: "2021-10-31" },
          account_summary: { ending_value: 410018.75, cash_balance: 18450 },
          holdings: [
            {
              symbol: "NVDA",
              name: "NVIDIA Corp",
              quantity: 250,
              price: 139.0,
              market_value: 34750.0,
              identifier_type: "ticker",
              currency: "USD",
            },
          ],
        },
      } as never,
      report as unknown as Record<string, unknown>,
    );

    expect(mirror.observation_date).toBe("2021-10-31");
    expect(mirror.is_stale_gt_30d).toBe(true);
    expect(mirror.currency).toBe("USD");
    expect(mirror.nws_report).toEqual(report);
    expect(JSON.stringify(mirror)).not.toContain("access-sandbox");
  });
});
