import { webcrypto } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("@/lib/finance/plaid-vault/vault-sync", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/finance/plaid-vault/vault-sync")>(),
  loadFinancialForVault: mocks.load,
}));
import { readSavedFinance } from "@/lib/finance-sharing/saved-source";
import { readPortfolioReviewInput } from "@/lib/finance-sharing/portfolio-review-input";
import { assertAdvisorSourceIntegrity } from "@/lib/finance-sharing/advisor-source-integrity";
import type { PortfolioData } from "@/components/finance/types/portfolio";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { applyConnectionLink, applySnapshot } from "@/lib/finance/plaid-vault/projection";
import { firstPlatypusSnapshot, FIRST_PLATYPUS, NOW } from "./plaid-vault/fixtures";
import { ADVISOR_SERVICES, matchAdvisorServices, normalizeAdvisorService } from "@/lib/advisor-review/matching";

const source = { kind: "statement" as const, snapshotId: "selected" };
const context: FinanceShareContext = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token", getIdToken: async () => "id", isCurrent: () => true };
const holding = { symbol: "AAPL", name: "Apple", quantity: 1, price: 100, market_value: 100 };
const financial = (portfolio: Record<string, unknown>) => ({ sources: { statement: { active_snapshot_id: "selected", snapshots: [{ id: "selected", canonical_v2: portfolio }] } } });
beforeEach(() => { vi.resetAllMocks(); vi.stubGlobal("crypto", webcrypto); });

describe("explicit advisor service matching", () => {
  const candidate = (id: string, servicesOffered: string[], verified = true) => ({ userId: id, personRef: id, servicesOffered, verified });
  it("requires a declared service, verification and a distinct person; ignores bios and prices", () => {
    const valid = candidate("actual", ["  Investment   Management  "]);
    const rows = [candidate("owner", ["Portfolio Management"]), candidate("unverified", ["Portfolio Management"], false),
      { ...candidate("bio-only", []), bio: "Portfolio Management, capital preservation", price: 0 },
      candidate("other-service", ["Tax Planning"]), valid, { ...valid }];
    expect(matchAdvisorServices(rows, "portfolio_management", "owner").map((match) => match.advisor.userId)).toEqual(["actual"]);
    expect(matchAdvisorServices(rows, "portfolio_management", "owner")[0]?.reason).toBe("Lists Portfolio Management among their services.");
    expect(normalizeAdvisorService("I'm not sure yet")).toBeNull();
    expect(ADVISOR_SERVICES).toHaveLength(4);
  });
  it("finds late matches in 100, 1000 and 10000 records without padding or inference", () => {
    for (const size of [100, 1000, 10000]) {
      const rows = Array.from({ length: size }, (_, i) => candidate(`advisor-${i}`, i >= size - 3 ? ["Retirement Planning"] : ["Financial planning"]));
      const before = JSON.stringify(rows);
      const matches = matchAdvisorServices(rows, "retirement_planning", "owner");
      expect(matches.map((match) => match.advisor.userId)).toEqual([`advisor-${size - 3}`, `advisor-${size - 2}`, `advisor-${size - 1}`]);
      expect(JSON.stringify(rows)).toBe(before);
      expect(matchAdvisorServices(rows, "estate_planning", "owner")).toEqual([]);
    }
  });
});

describe("advisor source integrity", () => {
  it("refuses Chat sharing of a previous statement that still exists after a switch", async () => {
    const oldPortfolio = { holdings: [holding], total_value: 100 };
    const active = { requireActiveSource: true };
    mocks.load.mockResolvedValue(financial(oldPortfolio));
    expect((await readSavedFinance(context, source, false, active)).portfolio.holdings).toHaveLength(1);
    mocks.load.mockResolvedValue({ sources: { statement: {
      active_snapshot_id: "next",
      snapshots: [
        { id: "selected", canonical_v2: oldPortfolio },
        { id: "next", canonical_v2: { ...oldPortfolio, holdings: [{ ...holding, symbol: "MSFT" }] } },
      ],
    } } });
    expect((await readSavedFinance(context, source)).portfolio.holdings).toHaveLength(1);
    await expect(readSavedFinance(context, source, false, active)).rejects.toThrow("active portfolio changed");
  });

  it("allows the exact selected USD statement when its entries survive normalization", async () => {
    mocks.load.mockResolvedValue(financial({ currency: "USD", holdings: [holding], total_value: 100 }));
    const saved = await readSavedFinance(context, source, true);
    expect(saved.portfolio.holdings).toHaveLength(1);
  });
  it.each([
    { market_value: -100 },
    { is_short: true },
    { is_short_position: true },
    { is_liability_position: true },
    { position_side: "short" },
    { position_side: "liability" },
  ])("refuses a statement with unsupported exposure %j before advisor review", async position => {
    mocks.load.mockResolvedValue(financial({ holdings: [{ ...holding, ...position }], total_value: 100 }));
    await expect(readSavedFinance(context, source, true)).rejects.toThrow("cannot be verified accurately");
  });
  it("checks the V7 source before normalization and rejects foreign currency", async () => {
    const v7 = { pkm_contract_version: "7.0.0", financial_core_v7: { active_source: "statement", accounts: { account: { account_id: "account", currency: "USD" } },
      securities: { sec: { symbol: "AAPL", name: "Apple" } }, positions: { one: { security_id: "sec", account_id: "account", quantity: 1, price: 100, market_value: 100 } },
      account_summary: { ending_value: 100, currency: "USD" }, total_value: 100 } };
    const active = { kind: "statement" as const, snapshotId: null };
    mocks.load.mockResolvedValue(v7);
    expect((await readSavedFinance(context, active, true)).portfolio.holdings).toHaveLength(1);
    mocks.load.mockResolvedValue({ ...v7, financial_core_v7: { ...v7.financial_core_v7, account_summary: { ending_value: 100, currency: "EUR" } } });
    await expect(readSavedFinance(context, active, true)).rejects.toThrow();
    mocks.load.mockResolvedValue({ ...v7, financial_core_v7: { ...v7.financial_core_v7, accounts: { account: { account_id: "account", currency: "EUR" } } } });
    await expect(readSavedFinance(context, active, true)).rejects.toThrow();
    mocks.load.mockResolvedValue({ ...v7, financial_core_v7: { ...v7.financial_core_v7, securities: { sec: { symbol: "AAPL", currency: "EUR" } }, positions: { one: { ...v7.financial_core_v7.positions.one, currency: "USD" } } } });
    await expect(readSavedFinance(context, active, true)).rejects.toThrow();
  });
  it("does not share V7 positions under an ambiguous statement identity", async () => {
    mocks.load.mockResolvedValue({
      pkm_contract_version: "7.0.0",
      financial_core_v7: {
        active_source: "statement",
        securities: { apple: { symbol: "AAPL" } },
        positions: { position: { security_id: "apple", quantity: 1, market_value: 100 } },
      },
      sources: { active_source: "statement", statement: { active_snapshot_id: "selected" } },
      source_artifacts_v7: { statement_snapshots: [
        { id: "original", artifact_ref: "sha256:original" },
        { id: "selected", artifact_ref: "sha256:selected" },
      ] },
    });
    await expect(readSavedFinance(context, source, false, { requireActiveSource: true }))
      .rejects.toThrow("active portfolio changed");
  });
  it("reads an untagged V7 position as USD but never hides another account's foreign currency", () => {
    const v7 = (other: Record<string, unknown>) => ({ financial_core_v7: { account_summary: { currency: "USD" }, accounts: { a: other, b: {} },
      securities: { sec: { symbol: "AAPL" } },
      positions: { one: { security_id: "sec", account_id: "b", quantity: 1, price: 100, market_value: 100 } } } });
    const portfolio = { holdings: [holding] } as PortfolioData;
    const active = { kind: "statement", snapshotId: null, representation: "current-v7" } as const;
    expect(() => assertAdvisorSourceIntegrity(v7({ currency: "USD" }), active, portfolio)).not.toThrow();
    expect(() => assertAdvisorSourceIntegrity(v7({ currency: "EUR" }), active, portfolio)).toThrow();
  });
  it("validates the V7 fallback rather than stale linked records", () => {
    const v7 = { connections_v1: { item: { item_id: "item" } },
      holdings_v1: { one: { item_id: "item", account_id: "account", security_id: "@@@", quantity: 1, institution_value: 100, iso_currency_code: "USD" } },
      accounts_v1: { account: { account_id: "account", item_id: "item", balances: { iso_currency_code: "USD" } } },
      securities_v1: {}, financial_core_v7: { accounts: { account: { currency: "USD" } },
        securities: { "@@@": { symbol: "AAPL", currency: "EUR" } },
        positions: { one: { security_id: "@@@", account_id: "account", quantity: 1, price: 100, market_value: 100, currency: "USD" } } } };
    const portfolio = { holdings: [{ ...holding, item_id: "item", account_id: "account", security_id: "@@@" }] } as PortfolioData;
    expect(() => assertAdvisorSourceIntegrity(v7, { kind: "plaid", snapshotId: null, representation: "current-v7" }, portfolio)).toThrow();
  });
  it("verifies the selected linked positions and rejects foreign currency", async () => {
    const linked = applyConnectionLink(null, { item_id: "sample", access_token: "fixture-only", institution: FIRST_PLATYPUS, products: ["investments"] }, NOW);
    const saved = applySnapshot(linked, "sample", firstPlatypusSnapshot("sample", "sample"), NOW);
    mocks.load.mockResolvedValue(saved);
    const result = await readSavedFinance(context, { kind: "plaid", snapshotId: null }, true);
    expect(result.portfolio.holdings?.length).toBeGreaterThan(0);
    const short = structuredClone(saved);
    Object.assign(Object.values(short.holdings_v1 ?? {})[0]!, { is_short_position: true });
    mocks.load.mockResolvedValue(short);
    await expect(readSavedFinance(context, { kind: "plaid", snapshotId: null }, true))
      .rejects.toThrow("cannot be verified accurately");
    const foreign = structuredClone(saved);
    const first = Object.values(foreign.holdings_v1 ?? {})[0]!;
    first.iso_currency_code = "EUR";
    mocks.load.mockResolvedValue(foreign);
    await expect(readSavedFinance(context, { kind: "plaid", snapshotId: null }, true)).rejects.toThrow();
    const conflicting = structuredClone(saved);
    const security = Object.values(conflicting.securities_v1 ?? {})[0]!;
    Object.assign(security, { currency: "EUR" });
    mocks.load.mockResolvedValue(conflicting);
    await expect(readSavedFinance(context, { kind: "plaid", snapshotId: null }, true)).rejects.toThrow();
  });
  it("reviews and shares the owner's canonical linked accounts cleanly while still rejecting invalid duplicates", async () => {
    const link = (item_id: string) => ({ item_id, access_token: "fixture-only", institution: FIRST_PLATYPUS, products: ["investments"] });
    const selected = { sources: { active_source: "plaid" } };
    const plaid = { kind: "plaid", snapshotId: null } as const;
    const single = applySnapshot(applyConnectionLink(selected, link("earlier"), NOW), "earlier", firstPlatypusSnapshot("earlier", "first"), NOW);
    mocks.load.mockResolvedValue(single);
    const original = await readPortfolioReviewInput(context, plaid);
    const next = "2026-09-24T12:00:00Z";
    const relink = applySnapshot(applyConnectionLink(single, link("later"), next), "later", firstPlatypusSnapshot("later", "second"), next);
    mocks.load.mockResolvedValue(relink);
    const reviewed = await readPortfolioReviewInput(context, plaid);
    expect(Object.keys(relink.holdings_v1!).length).toBe(2 * Object.keys(single.holdings_v1!).length);
    expect(reviewed.payload).toEqual(original.payload);
    expect(reviewed.model.hero.totalValue).toBe(original.model.hero.totalValue);
    const advisorShared = await readSavedFinance(context, plaid, true);
    expect(advisorShared.portfolio.holdings?.length).toBe(original.model.canonicalModel.positions.length);
    expect(advisorShared.model.hero.totalValue).toBe(original.model.hero.totalValue);

    const invalid = structuredClone(relink);
    const duplicate = Object.values(invalid.holdings_v1!).find(row => row.item_id === "later")!;
    duplicate.iso_currency_code = "EUR";
    mocks.load.mockResolvedValue(invalid);
    await expect(readPortfolioReviewInput(context, plaid)).rejects.toThrow("could not be verified");
    await expect(readSavedFinance(context, plaid, true)).rejects.toThrow("could not be verified");
    duplicate.iso_currency_code = "USD";
    duplicate.item_id = "earlier"; // The same account_id belongs only to the later item.
    await expect(readPortfolioReviewInput(context, plaid)).rejects.toThrow("could not be verified");
    await expect(readSavedFinance(context, plaid, true)).rejects.toThrow("could not be verified");
  });
  it("refuses a nonduplicate position lost in normalization and an ambiguous source identity", async () => {
    const plaid = { kind: "plaid", snapshotId: null } as const;
    const linked = applyConnectionLink({ sources: { active_source: "plaid" } },
      { item_id: "sample", access_token: "fixture-only", institution: FIRST_PLATYPUS, products: ["investments"] }, NOW);
    const saved = applySnapshot(linked, "sample", firstPlatypusSnapshot("sample", "sample"), NOW);
    const holdings = saved.holdings_v1!;
    const position = Object.values(holdings)[0]!;
    const savedSecurity = saved.securities_v1![position.security_id]!;
    const originalTicker = savedSecurity.ticker;
    savedSecurity.ticker = "@@@";
    mocks.load.mockResolvedValue(saved);
    await expect(readPortfolioReviewInput(context, plaid)).rejects.toThrow("could not be included");
    savedSecurity.ticker = originalTicker;
    holdings["unexpected-second-copy"] = { ...position };
    await expect(readPortfolioReviewInput(context, plaid)).rejects.toThrow("could not be verified");
  });
  it.each([
    { currency: "EUR", holdings: [holding], total_value: 100 },
    { currency: "USD", holdings: [{ ...holding, symbol: "", name: "Cash" }], total_value: 100 },
    { currency: "USD", holdings: [{ ...holding, market_value: undefined }], total_value: 100 },
    { currency: "USD", holdings: [{ ...holding, iso_currency_code: "USD", currency: "EUR" }], total_value: 100 },
  ])("refuses foreign, omitted, or missing source information before preview", async portfolio => {
    mocks.load.mockResolvedValue(financial(portfolio));
    await expect(readSavedFinance(context, source, true)).rejects.toThrow();
  });
  it("reads a statement with no currency tag as USD", async () => {
    mocks.load.mockResolvedValue(financial({ holdings: [holding], total_value: 100 }));
    expect((await readSavedFinance(context, source, true)).portfolio.holdings).toHaveLength(1);
  });
  it("resolves multi-snapshot V6 statements cleanly even after profile writes stamp pkm_contract_version 7.x without financial_core_v7", async () => {
    mocks.load.mockResolvedValue({
      pkm_contract_version: "7.0.0",
      sources: {
        active_source: "statement",
        statement: {
          active_snapshot_id: "selected",
          snapshots: [
            { id: "older", canonical_v2: { currency: "USD", holdings: [{ ...holding, symbol: "MSFT" }], total_value: 100 } },
            { id: "selected", canonical_v2: { currency: "USD", holdings: [holding], total_value: 100 } },
          ],
        },
      },
    });
    const saved = await readSavedFinance(context, source, true, {
      requireActiveSource: true,
      ownerPortfolioReview: true,
    });
    expect(saved.portfolio.holdings?.[0]?.symbol).toBe("AAPL");
    const reviewInput = await readPortfolioReviewInput(context, source);
    expect(reviewInput.payload.position_count).toBe(1);
  });
});
