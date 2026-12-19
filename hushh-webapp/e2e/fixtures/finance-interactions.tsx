import { AdvisorReviewFixture, PortfolioAnalysisFixture } from "./advisor-review";
import { FullscreenFlowShell } from "../../components/app-ui/fullscreen-flow-shell";
import { FinanceOnboardingFixture } from "./finance-onboarding";
import { PortfolioImportView } from "../../components/finance/views/portfolio-import-view";
import { KaiPreferencesWizard } from "../../components/finance/onboarding/FinancePreferencesWizard";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ImportProgressView } from "../../components/finance/views/import-progress-view";
import { DecisionCard } from "../../components/finance/views/decision-card";
import { HoldingRowActions } from "../../components/finance/holdings/holding-row-actions";
import { PortfolioReviewHoldingsTable } from "../../components/finance/holdings/portfolio-review-holdings-table";
import { ReviewEntriesSheet } from "../../components/finance/holdings/review-entries-sheet";
import { PortfolioReviewHoldingsPanel } from "../../components/finance/views/portfolio-review-layout";
import { RiaPicksList } from "../../components/finance/cards/renaissance-market-list";
import { OneMarketNewsBriefing } from "../../components/finance/cards/market-news-briefing";
import { SectorRotationChart } from "../../components/finance/cards/sector-rotation-chart";
import { MarketIndexDetailSurface } from "../../components/finance/cards/market-index-detail";
import type { MarketOverviewMetric } from "../../components/finance/cards/market-overview-grid";
import { PortfolioHistoryChart } from "../../components/finance/charts/portfolio-history-chart";
import financeStyles from "../../components/finance/shared/finance-workspace.module.css";
import { LineChart } from "../../components/icons";
import marketStyles from "../../components/finance/shared/market-briefing.module.css";

import { PortfolioReportAction } from "../../components/finance/cards/portfolio-report-action";
import { formatStatementBalanceDate } from "../../components/finance/views/portfolio-display-facts";
import { FinanceShareFlow } from "../../components/finance/sharing/finance-share-flow";
import { FinanceSharedDetail } from "../../components/finance/sharing/finance-shared-detail";
import { seedActiveFinanceShare, sharingModel } from "./finance-sharing-boundaries";
import { PortfolioOverview } from "../../components/finance/views/portfolio-overview";
import { IncomeFeesCard } from "../../components/finance/performance/performance-cards";
import { FinancePortfolioSharing } from "@/components/finance/sharing/finance-portfolio-sharing";
import { AllocationSection } from "../../components/finance/charts/allocation-section";
import { PortfolioAllocationBreakdown } from "../../components/finance/charts/portfolio-allocation-breakdown";
import { SectorAllocationChart } from "../../components/finance/charts/sector-allocation-chart";
import { SurfaceCard } from "../../components/app-ui/surfaces";
import { PortfolioBriefing } from "../../components/finance/views/portfolio-briefing";
import { PortfolioDashboardEmpty } from "../../components/finance/views/portfolio-dashboard-empty";
import { AnalysisHistoryList } from "../../components/finance/views/analysis-history-list";
import { AnalysisSummaryView } from "../../components/finance/views/analysis-summary-view";
import { StockComparisonPreview } from "../../components/finance/cards/stock-comparison-preview";
import { PortfolioAllocationBar } from "../../components/finance/charts/portfolio-allocation-bar";
import { HoldingDetailsDrawer } from "../../components/finance/holdings/holding-details-drawer";
import { DataTable } from "../../components/app-ui/data-table";
import { holdingTableColumns } from "../../components/finance/holdings/holding-table-columns";
import { toHoldingViewModel } from "../../components/finance/holdings/holding-view-model";
import { mapPortfolioToDashboardViewModel } from "../../components/finance/views/dashboard-data-mapper";
import type { PortfolioData } from "../../components/finance/types/portfolio";
import type { HoldingsListItem } from "../../components/finance/holdings/holding-view-model";
import { groupHoldingPositions, prepareHoldingEntryEdit } from "../../lib/finance/holding-positions";
import { EditHoldingModal } from "../../components/finance/modals/edit-holding-modal";
import { SwipeViews } from "../../packages/morphy/src/ui/swipe-views";
import { SettingsGroup, SettingsRow } from "../../components/app-ui/settings-ui";
import type { StockQuoteLoader } from "../../lib/services/public-stock-quote";

const samplePortfolio: PortfolioData = { account_summary: { beginning_value: 24000, ending_value: 24680.42, cash_balance: 2000, net_deposits_period: 500 },
  holdings: [{ symbol: "TEST", name: "Sample Company", market_value: 22680.42, price: 226.8042, quantity: 100, cost_basis: 21000, asset_type: "Common Stock", sector: "Technology", source_type: "Statement", institution_price_as_of: "2026-10-20T20:00:00Z" }] };
const sampleModel = mapPortfolioToDashboardViewModel(samplePortfolio);
const sampleSectorHoldings = Array.from({ length: 6 }, (_, index) => ({
  symbol: `TEST${index + 1}`,
  name: `Sample holding ${index + 1}`,
  market_value: 1_000 - index * 100,
  sector: "Healthcare",
}));
const savedEntry = { ticker: "TEST", timestamp: "2026-10-20T20:00:00Z", decision: "hold", confidence: .82, consensus_reached: false,
  agent_votes: { fundamental: "buy", sentiment: "hold", valuation: "reduce" }, final_statement: "Consider valuation alongside company strength and your portfolio exposure.",
  raw_card: { company_strength_score: 7, market_trend_score: 6, fair_value_score: 5, short_recommendation: "Consider valuation alongside company strength and your portfolio exposure." }, companyName: "Sample Company With A Deliberately Long Name" };

const observedFixture = Array.from({ length: 31 }, (_, index) => ({
  date: new Date(Date.UTC(2026, 8, 20 + index)).toISOString(),
  value: 440 + index / 2 + Math.sin(index) * 3,
}));

const loadSampleHistory = async () => ({ points: observedFixture, stale: false, cached: true, source: "Synthetic daily fixture", retrievedAt: "2026-10-20T20:00:00Z" });
const loadSampleQuote: StockQuoteLoader = async (symbol) => {
  document.body.dataset.quoteReads = String(Number(document.body.dataset.quoteReads || 0) + 1);
  if (document.body.dataset.quoteMode === "unavailable") return null;
  return { symbol, price: symbol === "BRK-B" ? 456.78 : 234.56, changePct: 1.2,
    quotedAt: "2026-10-20T20:00:00Z", source: "Synthetic quote fixture", stale: true, delayed: false };
};

function FinanceSharingFixture() {
  const [open, setOpen] = useState(false);
  const [received, setReceived] = useState(false);
  return <section className="mt-8">
    <p>Finance sharing · synthetic figures and connections</p>
    <button onClick={() => setOpen(true)}>Open sample Finance sharing</button>
    <button onClick={() => { seedActiveFinanceShare(); setOpen(true); }}>Open sample existing Finance access</button>
    <button onClick={() => setReceived(true)}>Open sample received Finance</button>
    <FinanceShareFlow open={open} onOpenChange={setOpen} model={sharingModel} source={{ kind: "statement", snapshotId: null }} />
    <FinanceSharedDetail grantId={received ? "22222222-2222-4222-8222-222222222222" : null} onClose={() => setReceived(false)} />
  </section>;
}

const importReviewPositions = groupHoldingPositions([
  { client_id: "aapl", symbol: "AAPL", name: "Apple Inc.", quantity: 42, price: 229.14, market_value: 9623.88, cost_basis: 8405.46 },
  { client_id: "vti", symbol: "VTI", name: "Vanguard Total Stock Market ETF", quantity: 36, price: 29624.12, market_value: 1066468.32, cost_basis: 995616.16 },
]);
const importReviewValue = importReviewPositions.reduce((total, row) => total + row.market_value, 0);

function PortfolioImportReviewFixture() {
  const [selected, setSelected] = useState<string | null>(null);
  const position = importReviewPositions.find((row) => row.client_id === selected);
  return <div data-testid="import-holdings-review-fixture" className={financeStyles.detail}>
    <PortfolioReviewHoldingsPanel>
      <PortfolioReviewHoldingsTable positions={importReviewPositions} totalValue={importReviewValue} onManageEntries={setSelected} />
    </PortfolioReviewHoldingsPanel>
    <ReviewEntriesSheet
      open={Boolean(position)}
      position={position ? toHoldingViewModel(position, importReviewValue) : null}
      entries={position?.entries.map((entry) => toHoldingViewModel(entry, importReviewValue)) ?? []}
      onOpenChange={(open) => { if (!open) setSelected(null); }}
      onEditEntry={() => {}}
      onToggleDeleteEntry={() => {}}
      onAddEntry={() => {}}
    />
  </div>;
}

function GroupedHoldingsFixture() {
  const [entries, setEntries] = useState<HoldingsListItem[]>([
    { client_id: "entry-one", entry_id: "entry-one", symbol: "TEST", name: "Sample Company", quantity: 10, price: 130, market_value: 1300, cost_basis: 1000, account_id: "sample", acquisition_date: "2026-01-10" },
    { client_id: "entry-two", entry_id: "entry-two", symbol: "TEST", name: "Sample Company", quantity: 5, price: 130, market_value: 650, cost_basis: 600, account_id: "sample", acquisition_date: "2026-05-10" },
  ]);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<HoldingsListItem | null>(null);
  const groups = groupHoldingPositions(entries);
  const total = groups.reduce((sum, row) => sum + row.market_value, 0);
  const position = groups.find(row => row.client_id === selected);
  return <section data-testid="grouped-holdings-fixture" className={`${financeStyles.workspace} mt-8`}>
    <h2>Grouped holdings · sample figures</h2>
    <div className="md:hidden"><SettingsGroup>{groups.map(row => <SettingsRow key={row.client_id}
      title={row.symbol} description={`${row.name} · ${row.entries.length} entries`} trailing={`$${row.market_value.toFixed(2)}`}
      ariaLabel={`View ${row.symbol} entries`} onClick={() => setSelected(row.client_id)} />)}</SettingsGroup></div>
    <div className="hidden md:block"><DataTable columns={holdingTableColumns(total, setSelected)} data={groups} onRowClick={row => setSelected(row.client_id)} /></div>
    <HoldingDetailsDrawer open={Boolean(position) && !editing} holding={position ? toHoldingViewModel(position, total) : null}
      entries={position?.entries.map(row => toHoldingViewModel(row, total))} canManageHoldings loadHistory={loadSampleHistory}
      onOpenChange={open => { if (!open) setSelected(null); }}
      onEditEntry={id => setEditing(entries.find(row => row.client_id === id)!)}
      onToggleDeleteEntry={id => setEntries(rows => rows.map(row => row.client_id === id ? { ...row, pending_delete: !row.pending_delete } : row))}
      onAddEntry={() => setEditing({ ...position!.entries[0]!, client_id: "entry-new", entry_id: "entry-new", quantity: 0, price: 0, market_value: 0, cost_basis: undefined, acquisition_date: undefined })} />
    <EditHoldingModal isOpen={Boolean(editing)} holding={editing} onClose={() => setEditing(null)} onSave={updated => {
      const next = prepareHoldingEntryEdit(updated, editing, entries) as HoldingsListItem;
      setEntries(rows => rows.some(row => row.client_id === next.client_id) ? rows.map(row => row.client_id === next.client_id ? next : row) : [...rows, next]);
      setEditing(null);
    }} />
  </section>;
}

function Fixture() {
  const [swipeTab, setSwipeTab] = useState("market");
  const [holdingOpen, setHoldingOpen] = useState(false);
  const [missingValue, setMissingValue] = useState(false);
  const [updated, setUpdated] = useState(false);
  const [action, setAction] = useState("");
  const [allocationSelection, setAllocationSelection] = useState<string | null>(null);
  const [indexMetric, setIndexMetric] = useState<MarketOverviewMetric | null>(null);
  return <main className="mx-auto max-w-3xl p-4">
    <section data-testid="finance-import-fixture"><FullscreenFlowShell width="agent"><PortfolioImportView onFileSelect={() => {}} onSkip={() => {}} /></FullscreenFlowShell></section>
    <section data-testid="finance-preferences-fixture"><KaiPreferencesWizard mode="onboarding" onComplete={() => setAction("Preferences saved")} /></section>
    <section data-testid="finance-received-only-fixture" className="-mx-4 mt-4 p-4">
      <PortfolioDashboardEmpty onFileSelect={() => setAction("Upload statement")}
        onConnectPlaid={() => setAction("Connect Plaid")} onPreloadSchema={() => setAction("Try sample")} />
    </section>
    <GroupedHoldingsFixture />
    <PortfolioImportReviewFixture />
    <section data-testid="finance-import-status">
      <button onClick={() => setUpdated(true)}>Finish reading statement</button>
      <ImportProgressView stage={updated ? "validating" : "extracting"} onCancel={() => setAction("Cancelled")} />
    </section>
    <FinanceSharingFixture />
    <AdvisorReviewFixture /><PortfolioAnalysisFixture />
    <div data-testid="after-import">After import</div>
    <div data-testid="review-scroll" style={{ height: 220, overflow: "auto" }}>
      <HoldingRowActions symbol="TEST" layout="row" onEdit={() => setAction("Edit TEST")} onToggleDelete={() => setAction("Delete TEST")} />
      <div style={{ height: 800 }}>Other holdings</div>
    </div>
    <output data-testid="action-result">{action}</output>
    <DecisionCard result={{ ticker: "TEST", decision: "buy", confidence: 0.82,
      consensus_reached: false, final_statement: "Example verdict",
      agent_votes: { fundamental: "buy", technical: "hold", sentiment: "reduce" },
      dissenting_opinions: ["Example dissent"], raw_card: {} }} />
    <section data-testid="market-news-iphone-fixture" className="mt-8 [--one-link:var(--app-accent-deep)]">
      <OneMarketNewsBriefing rows={[0, 1, 2, 3].map((index) => ({ symbol: "TEST", title: index === 0
          ? "Foreign investors bought shares across several Indian sectors in November, reversing a sharp outflow over the previous two months and setting a new monthly record for the domestic market"
          : `Market fixture story ${index}`,
        summary: index === 1 ? "A short summary from the publisher." : undefined,
        url: `https://publisher.test/story-${index}`, published_at: "2026-10-20T20:00:00Z", source_name: "Publisher", provider: "fixture", degraded: false,
        image_url: index >= 2 ? null : "https://images.example.test/large.png",
        image_thumbnail_url: index === 0 ? "https://images.example.test/small.png" : `https://images.example.test/story-${index}-small.png`,
        source_logo_url: index === 2 ? "https://images.example.test/publisher.png" : null }))} />
    </section>
    <section data-testid="portfolio-chart-fixture" className={`${financeStyles.workspace} mx-auto mt-8 w-full`}>
      <SurfaceCard><PortfolioHistoryChart height={220} data={observedFixture.map(point => ({ ...point, value: point.value * 54 }))} /></SurfaceCard>
    </section>
    <section data-testid="portfolio-overview-fixture" className={`${financeStyles.workspace} mx-auto mt-8 w-full`}>
      <p className="mb-4 text-xs text-muted-foreground">Design verification · Sample figures only</p>
      {action === "Open allocation" ? (
        <SurfaceCard>
          <AllocationSection title="Asset mix" embedded>
            <PortfolioAllocationBreakdown data={sampleModel.allocation} totalValue={sampleModel.hero.totalValue} selectedName={allocationSelection} onSelectionChange={setAllocationSelection} />
          </AllocationSection>
        </SurfaceCard>
      ) : (
        <PortfolioOverview
          briefing={<PortfolioBriefing
            review={document.body.dataset.portfolioReviewFallback === "true" ? undefined : {
              takeaway: "One company accounts for most of your balance, so a bad quarter there could pull down your whole portfolio.",
            }}
            model={sampleModel}
            preferences={{ investment_horizon: "long_term", drawdown_response: "buy_more", volatility_preference: "large", loss_capacity: "flexible" }}
            netDeposits={document.body.dataset.portfolioSingleReview === "true" ? undefined : sampleModel.summaryMetrics.netDepositsPeriod}
            onOpen={() => setAction("Open analysis")}
          />}
          sharing={<FinancePortfolioSharing model={sampleModel} source={{ kind: "statement", snapshotId: null }} />}
          model={sampleModel}
          portfolio={samplePortfolio}
          source="Statement"
          importLabel="CSV"
          period={formatStatementBalanceDate({ statementPeriodEnd: "2026-10-31" })}
          onImport={() => setAction("Import portfolio")}
          onOpenSection={section => setAction(`Open ${section}`)}
          action={<PortfolioReportAction className={financeStyles.portfolioHeroReportAction} model={sampleModel} source="Sample" period="October 2026" onExport={() => setAction("Export report")} />}
        />
      )}
      <button className="mt-4 min-h-11" onClick={() => { setMissingValue(false); setHoldingOpen(true); }}>Open sample holding</button>
      <button className="min-h-11" onClick={() => { setMissingValue(true); setHoldingOpen(true); }}>Open unpriced holding</button>
      <HoldingDetailsDrawer loadHistory={loadSampleHistory} open={holdingOpen} onOpenChange={setHoldingOpen} holding={toHoldingViewModel({ ...samplePortfolio.holdings![0]!, client_id: "sample",
        price_unavailable: missingValue, market_value_unavailable: missingValue,
      }, 24680.42)} onEdit={() => setAction("Edit sample")} onToggleDelete={() => setAction("Delete sample")} />
    </section>
    <section data-testid="holdings-table-fixture" className="mx-auto mt-8 w-full">
      <DataTable columns={holdingTableColumns(24680.42)} data={samplePortfolio.holdings!.map((row, index) => ({ ...row, client_id: `sample-${index}` }))} tableClassName="w-full [&_th]:px-2 [&_td]:px-2 [&_td]:align-middle" />
    </section>
    <section data-testid="finance-history-fixture" className={`${financeStyles.workspace} mx-auto mt-8 w-full`}>
      <AnalysisHistoryList entries={[savedEntry]} onOpen={() => setAction("Open saved")} onDelete={() => setAction("Delete saved")} />
    </section>
    <section data-testid="finance-subpages-fixture" className={`${financeStyles.workspace} mx-auto mt-8 w-full space-y-5`}>
      <PortfolioAllocationBar data={sampleModel.allocation} totalValue={sampleModel.hero.totalValue} />
      <IncomeFeesCard metrics={{
        ...sampleModel.summaryMetrics,
        totalIncomePeriod: 694,
        totalIncomeYtd: 694,
        totalFees: 0,
        investmentGainLoss: 1543200,
      }} />
      <SectorAllocationChart holdings={sampleSectorHoldings} embedded />
      <AnalysisSummaryView entry={savedEntry} embedded showHeader={false} />
      <StockComparisonPreview embeddedInDetailSurface preview={{ symbol: "TEST", quote: { company_name: "Sample Company", price: 226.8, change_pct: 1.2, sector: "Technology", as_of: "2026-10-20T20:00:00Z" },
        list_match: { in_list: true, tier: "KING", recommendation_bias: "Hold", sector: "Technology", fcf_billions: 4, investment_thesis: "Full investment thesis remains readable on a phone. Consider durable cash generation, competitive position, valuation assumptions and risks alongside the needs of your own portfolio." }, pick_sources: [], active_pick_source: "default" } as Parameters<typeof StockComparisonPreview>[0]["preview"]} onStartDebate={() => setAction("Start analysis")} />
    </section>
    <section data-testid="market-iphone-fixture" className={`${financeStyles.workspace} mx-auto mt-8 w-full`}>
      <RiaPicksList controlMode="adaptive-surface" loadQuote={loadSampleQuote} loadHistory={async () => ({ points: observedFixture, stale: true, retrievedAt: "2026-10-20T20:00:00Z" })} rows={[
        { symbol: "BRK-B", company_name: "Berkshire Hathaway Inc. Class B", sector: "Financials", tier: "KING", market_cap: 850_000_000_000,
          company_facts: { symbol: "BRK-B", summary: "This synthetic company profile describes several operating businesses. It serves customers through a range of subsidiaries. Additional details remain available in the complete profile for people who want to continue reading." },
          price: null, change_pct: null, volume: 1000, degraded: true, as_of: null, source_tags: ["layout fixture"] },
        { symbol: "AAPL", company_name: "Apple Inc", sector: "Technology", tier: "ACE", market_cap: 3_500_000_000_000,
          price: 234.56, change_pct: -0.4, volume: 1000, degraded: false, as_of: "2026-10-20T20:00:00Z", source_tags: ["layout fixture"] },
      ]} />
    </section>
    <section data-testid="sector-iphone-fixture" className={`app-page-shell ${marketStyles.typography} mt-8`}>
      <SectorRotationChart rows={Array.from({ length: 11 }, (_, index) => ({
        sector: index === 5 ? "Communication Services" : `Sector ${index}`,
        change_pct: index - 5, change_1w_pct: 5 - index,
        period_start_1d: "2026-10-19", period_start_1w: "2026-10-13", period_end: "2026-10-20",
        basis: "Sector ETF price return",
      }))} />
    </section>
    <section className="mt-8">
      {["S&P 500", "NASDAQ Composite", "Dow Jones", "Russell 2000"].map((label) => <button key={label} onClick={() => setIndexMetric({
        label, value: "7,712.57", delta: "+0.28%", tone: "positive", icon: LineChart, degraded: true,
        sparkline: [7695, 7702, 7698, 7708, 7705, 7712.57],
        detailPanel: { title: label, summary: "US equity index · points", value: "7,712.57", delta: "+0.28%", statusLabel: "Cached",
          facts: [{ label: "Source", value: "Yahoo Chart (Batch)" }, { label: "Quoted", value: "Oct 21, 2:15 AM" }],
          sections: [{ title: "About this quote", lines: ["Index levels and daily changes reflect the provider quote time above."] },
            { title: "Why it matters", lines: ["Use this benchmark to understand broad market conditions before reviewing advisor ideas or individual investments."] }],
        },
      })}>Open {label} detail</button>)}
      <MarketIndexDetailSurface metric={indexMetric} open={Boolean(indexMetric)} onOpenChange={(open) => { if (!open) setIndexMetric(null); }} />
    </section>
    <section data-testid="finance-swipe-gap" className="mt-8 w-full">
      <button onClick={() => setSwipeTab("market")}>Swipe market</button><button onClick={() => setSwipeTab("portfolio")}>Swipe portfolio</button>
      <SwipeViews tabSetId="finance-gap-fixture" activeValue={swipeTab} onSelectionChange={setSwipeTab} panelGap={24} heightMode="active"
        options={[{ value: "market", label: "Market" }, { value: "portfolio", label: "Portfolio" }]}>
        <div data-testid="swipe-card-market" style={{ height: 180, width: "100%", background: "#ddd" }}>Market</div>
        <div data-testid="swipe-card-portfolio" style={{ height: 180, width: "100%", background: "#aaa" }}>Portfolio</div>
      </SwipeViews>
    </section>
  </main>;
}
createRoot(document.getElementById("root")!).render(document.body.dataset.financeOnboarding ? <FinanceOnboardingFixture />
  : document.body.dataset.advisorOnly ? <main className={`${financeStyles.workspace} mx-auto max-w-3xl p-4`}><AdvisorReviewFixture /><PortfolioAnalysisFixture /></main>
  : <Fixture />);
