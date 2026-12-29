import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { KaiMarketPreviewView } from "@/components/finance/views/finance-market-preview-view";

const { readDecisions, fetchFacts } = vi.hoisted(() => ({
  readDecisions: vi.fn().mockResolvedValue({}),
  fetchFacts: vi.fn().mockResolvedValue({}),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/one/finance",
  useSearchParams: () => new URLSearchParams("tab=market"),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "fixture-key" }) }));
vi.mock("@/lib/services/finance-history-service", () => ({
  KaiHistoryService: { getLocalLatestDecisions: readDecisions },
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getKaiMarketCompanyFacts: fetchFacts },
}));
vi.mock("@/components/finance/shared/finance-market-home-context", () => {
  const payload = { movers: { gainers: [{ symbol: "ACME", company_name: "Acme Inc", price: 10, change_pct: 1 }] } };
  return { useKaiMarketHome: () => ({ payload }) };
});
vi.mock("@/lib/finance/use-market-currency", () => ({ useMarketCurrency: () => ({ region: "US" }) }));
vi.mock("@/lib/finance/use-india-market-home", () => ({ useIndiaMarketHome: () => ({}) }));
vi.mock("@/lib/finance/use-live-market-quotes", () => ({
  isMarketSessionOpen: () => false,
  useLiveMarketQuotes: () => ({ quotes: {}, flashBySymbol: {}, livePointsBySymbol: {} }),
}));
vi.mock("@/lib/finance/stock-history-resource", () => ({
  useStockHistoryLoader: () => undefined,
  useVisibleHistoryPreview: () => undefined,
  historyRowIntent: () => ({}),
}));
vi.mock("@/components/finance/cards/finance-money-summary-card", () => ({ FinanceMoneySummaryCard: () => null }));
vi.mock("@/components/finance/cards/stock-detail-content", () => ({ StockDetailContent: () => null }));

it("reads saved decisions only for an open mover and retries missing company facts on reopen", async () => {
  render(<KaiMarketPreviewView />);
  const mover = screen.getByRole("button", { name: /ACME/ });
  expect(readDecisions).not.toHaveBeenCalled();
  expect(fetchFacts).not.toHaveBeenCalled();

  fireEvent.click(mover);
  expect(await screen.findByRole("button", { name: "Analyze ACME" })).toBeVisible();
  expect(readDecisions).toHaveBeenCalledWith({ userId: "owner", vaultKey: "fixture-key" });
  expect(fetchFacts).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Close detail panel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(readDecisions).toHaveBeenCalledTimes(1);
  expect(fetchFacts.mock.calls[0]![0].signal.aborted).toBe(true);

  fireEvent.click(mover);
  expect(await screen.findByRole("button", { name: "Analyze ACME" })).toBeVisible();
  expect(readDecisions).toHaveBeenCalledTimes(2);
  expect(fetchFacts).toHaveBeenCalledTimes(2);
});
