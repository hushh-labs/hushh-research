"use client";

import { useMemo } from "react";
import { BarChart3, GitCompareArrows, Loader2, Search, SearchCheck } from "@/components/icons";
import { useOptionalAuth } from "@/lib/firebase/auth-context";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { useOptionalVault } from "@/lib/vault/vault-context";

import { SectionHeader } from "@/components/app-ui/page-sections";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceInset,
} from "@/components/app-ui/surfaces";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@hushh/morphy/ui/button";
import {
  type KaiHomePickSource,
  type KaiStockPreviewResponse,
} from "@/lib/services/api-service";
import { cn } from "@/lib/utils";
import { marketSnapshotForTicker, type TickerMarketSnapshot } from "@/lib/finance/market-snapshot";

import {
  formatNativeCurrency,
  inferListingCurrency,
} from "@/lib/finance/market-value-format";
import { resolveEquitySector } from "@/lib/finance/sector-classification";

function toPlainRecommendationBadge(raw?: string | null): string | null {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return null;
  if (clean.includes("buy") || clean.includes("bull") || clean.includes("outperform")) return "Buy";
  if (clean.includes("sell") || clean.includes("reduce") || clean.includes("bear") || clean.includes("avoid")) return "Sell";
  if (clean.includes("hold") || clean.includes("neutral") || clean.includes("watch")) return "Hold";
  return null;
}
function formatPercent(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "Change unavailable";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function formatFcf(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return `$${value.toFixed(value >= 10 ? 0 : 1)}B FCF`;
}

function describeAdvisorState(
  state: "ready" | "pending" | "unavailable",
  tickerStatus: "included" | "excluded" | "screened" | "not_listed" | "pending" | "unavailable"
): string {
  if (state === "pending") {
    return "Your advisor connection is active, but the shared package is not published yet.";
  }
  if (state === "unavailable") {
    return "One is falling back to the default list because the advisor package is unavailable right now.";
  }
  if (tickerStatus === "included") {
    return "This stock is included in the advisor package and will shape the debate context directly.";
  }
  if (tickerStatus === "excluded") {
    return "This stock is on the advisor avoid list and will enter the debate with that caution attached.";
  }
  if (tickerStatus === "screened") {
    return "This stock is not explicitly listed, but the advisor screening rubric will still shape the debate.";
  }
  return "This stock is not explicitly listed in the advisor package.";
}

export function StockComparisonPreview({
  preview,
  marketSnapshot = null,
  loading = false,
  error,
  onStartDebate,
  onBrowseRecommendations,
  onChangeStock,
  activePickSource,
  onPickSourceChange,
  compact = false,
  starting = false,
  embeddedInDetailSurface = false,
  showStartAction = true,
}: {
  preview: KaiStockPreviewResponse | null;
  marketSnapshot?: TickerMarketSnapshot | null;
  loading?: boolean;
  error?: string | null;
  onStartDebate?: () => void;
  onBrowseRecommendations?: () => void;
  onChangeStock?: () => void;
  activePickSource?: string;
  onPickSourceChange?: (sourceId: string) => void;
  compact?: boolean;
  starting?: boolean;
  embeddedInDetailSurface?: boolean;
  showStartAction?: boolean;
}) {
  const auth = useOptionalAuth();
  const vault = useOptionalVault();
  const userId = auth?.userId ?? null;
  const isVaultUnlocked = vault?.isVaultUnlocked ?? false;
  const previewSymbol = String(preview?.symbol ?? marketSnapshot?.ticker ?? "").trim().toUpperCase();
  const localPosition = useMemo(() => {
    if (!userId || !isVaultUnlocked || !previewSymbol) return null;
    const cache = CacheService.getInstance();
    const cached =
      cache.get<Record<string, unknown>>(CACHE_KEYS.PORTFOLIO_DATA(userId)) ??
      cache.get<Record<string, unknown>>(CACHE_KEYS.DOMAIN_DATA(userId, "financial"));
    const portfolioObj =
      cached && typeof cached === "object" && cached.portfolio && typeof cached.portfolio === "object"
        ? (cached.portfolio as Record<string, unknown>)
        : cached;
    if (!portfolioObj || !Array.isArray(portfolioObj.holdings)) return { hasPortfolio: false as const };
    const holdings = portfolioObj.holdings as Array<Record<string, unknown>>;
    const matched = holdings.filter((row) => {
      if (!row || row.is_cash_equivalent === true) return false;
      const sym = String(row.symbol || "").trim().toUpperCase();
      return sym === previewSymbol;
    });
    if (matched.length === 0) return { hasPortfolio: true as const, owned: false as const };
    const shares = matched.reduce((sum, r) => sum + (Number(r.quantity) || 0), 0);
    const marketValue = matched.reduce((sum, r) => sum + (Number(r.market_value) || 0), 0);
    const totalValue = Number(portfolioObj.total_value) || holdings.reduce((sum, r) => sum + (Number(r.market_value) || 0), 0);
    const weightPct = totalValue > 0 && marketValue > 0 ? (marketValue / totalValue) * 100 : null;
    return { hasPortfolio: true as const, owned: true as const, shares, marketValue, weightPct };
  }, [isVaultUnlocked, previewSymbol, userId]);

  const displaySources = preview?.pick_sources || [];
  const selectedSource =
    displaySources.find((source) => source.id === (activePickSource || preview?.active_pick_source)) ||
    displaySources[0] ||
    null;
  const advisorSummary = preview?.advisor_summary ?? null;
  const directQuote = preview?.quote;
  const fallback = marketSnapshotForTicker(marketSnapshot, preview?.symbol ?? marketSnapshot?.ticker ?? "");
  const usingSnapshot = fallback?.last_price != null && !(directQuote?.price != null && directQuote.price > 0);
  const price = usingSnapshot ? fallback.last_price : directQuote?.price;
  const quoteCurrency = inferListingCurrency(
    preview?.symbol ?? marketSnapshot?.ticker,
    (directQuote as { currency?: string | null } | undefined)?.currency,
  );
  const change = usingSnapshot ? fallback.change_pct : directQuote?.change_pct;
  const asOf = usingSnapshot ? fallback.observed_at : directQuote?.as_of;
  const canonicalSector = resolveEquitySector({
    symbol: preview?.symbol ?? marketSnapshot?.ticker,
    name: fallback?.company_name || directQuote?.company_name || preview?.list_match?.company_name,
    holdingSector: directQuote?.sector || preview?.list_match?.sector,
  });
  const plainBiasBadge = toPlainRecommendationBadge(preview?.list_match?.recommendation_bias);
  const quoteCard = (
    <SurfaceInset className={embeddedInDetailSurface ? "rounded-none border-0 !bg-transparent p-3 shadow-none" : "p-4"}>
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <p className="ui-text-row-description text-muted-foreground">{usingSnapshot ? "Market snapshot" : "Market quote"}</p>
          {!embeddedInDetailSurface ? <h3 className="ui-text-section-label">{fallback?.company_name || directQuote?.company_name || preview?.symbol}</h3> : null}
          {canonicalSector ? <p className="ui-text-row-description text-muted-foreground" data-testid="stock-preview-quote-sector">{canonicalSector}</p> : null}
        </div>
        {!embeddedInDetailSurface && preview ? <Badge variant="secondary">{preview.symbol}</Badge> : null}
      </div>
      <div className={cn("flex flex-wrap items-end gap-x-4 gap-y-2", embeddedInDetailSurface ? "mt-2" : "mt-4")}>
        <p className="ui-text-row-label-emphasized tabular-nums">{formatNativeCurrency(price, quoteCurrency)}</p>
        {change != null ? <p className={cn("ui-text-row-label-emphasized tabular-nums", change > 0 ? "text-emerald-600" : change < 0 ? "text-rose-600" : "text-muted-foreground")}>
          {formatPercent(change)}
        </p> : null}
      </div>
      {(price != null || change != null) && asOf && Number.isFinite(Date.parse(asOf)) ? (
        <time dateTime={asOf} className="ui-text-row-description mt-1 block text-muted-foreground">{new Date(asOf).toLocaleString()}</time>
      ) : null}
    </SurfaceInset>
  );

  return (
    <section>
      <SurfaceCard
        tone="feature"
        className={cn(
          embeddedInDetailSurface &&
            "rounded-none border-0 !bg-transparent shadow-none",
        )}
      >
        <SurfaceCardContent
          className={cn(
            embeddedInDetailSurface ? "space-y-2" : "space-y-6",
            embeddedInDetailSurface
              ? "px-4 pb-2 pt-1 sm:px-5 sm:pb-4 sm:pt-2"
              : compact
                ? "p-4 sm:p-5"
                : "p-5 sm:p-6",
          )}
        >
          {!embeddedInDetailSurface ? (
            <SectionHeader
            eyebrow="Stock preview"
            title={preview ? `${preview.symbol} vs the active picks list` : "Compare before debate"}
            description={
              preview
                ? "Confirm the live quote against the current Finance list source before you launch the debate."
                : "One is preparing a live quote and list comparison."
            }
            icon={GitCompareArrows}
            accent="default"
            actions={
              onBrowseRecommendations || onChangeStock ? (
                // Both action pills must stay fully visible on narrow iOS
                // widths. `flex-nowrap` previously let "Change stock" overflow
                // and clip off the card's right edge (see bug report). Allow the
                // row to WRAP the second pill onto a new line instead of
                // clipping it, and give the group full width so it aligns left
                // under the title on phones and right on wider screens.
                <div className="flex w-full flex-wrap items-center justify-start gap-1.5 sm:w-auto sm:justify-end">
                  {onBrowseRecommendations ? (
                    <Button
                      type="button"
                      variant="none"
                      effect="fade"
                      size="sm"
                      className="min-w-0 whitespace-nowrap px-2.5 text-xs sm:text-sm"
                      onClick={onBrowseRecommendations}
                    >
                      Recommendations
                    </Button>
                  ) : null}
                  {onChangeStock ? (
                    <Button
                      type="button"
                      variant="none"
                      effect="fade"
                      size="sm"
                      className="min-w-0 whitespace-nowrap px-2.5 text-xs sm:text-sm"
                      onClick={onChangeStock}
                    >
                      <Search className="mr-1 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      Change stock
                    </Button>
                  ) : null}
                </div>
              ) : null
            }
            />
          ) : null}

          {loading ? (
            <div className="flex items-center gap-2 px-1 py-1 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading stock preview...
            </div>
          ) : null}

          {error ? <p className="px-1 py-1 text-sm text-red-500">{error}</p> : null}
          {(loading || error || !preview) && usingSnapshot ? quoteCard : null}

          {preview ? (
            <SurfaceInset
              className={cn(
                embeddedInDetailSurface
                  ? "rounded-none border-0 !bg-transparent p-0 shadow-none"
                  : "p-4",
              )}
            >
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <p className="text-one-caption font-normal leading-[18px] tracking-normal text-muted-foreground">
                    Research source
                  </p>
                  <p className="text-sm text-muted-foreground">
                    Used for this analysis and its saved result.
                  </p>
                </div>
                <div className="w-full shrink-0 sm:w-[220px]">
                  {displaySources.length > 1 ? (
                  <Select
                    value={selectedSource?.id || preview.active_pick_source || "default"}
                    onValueChange={(nextValue) => {
                      if (!onPickSourceChange || nextValue === selectedSource?.id) return;
                      onPickSourceChange(nextValue);
                    }}
                  >
                    <SelectTrigger className="h-10 w-full rounded-full border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] text-left shadow-[var(--shadow-xs)]">
                      <SelectValue placeholder="Default list" />
                    </SelectTrigger>
                    <SelectContent
                      data-one-type-scale="16-14-12"
                      align="end"
                      position="popper"
                      className="w-[var(--radix-select-trigger-width)] min-w-[220px]"
                    >
                      {displaySources.map((source: KaiHomePickSource) => (
                        <SelectItem key={source.id} value={source.id}>
                          {source.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>) : <p className="text-sm font-medium">{selectedSource?.label || preview.list_match.label || "List source unavailable"}</p>}
                </div>
              </div>
            </SurfaceInset>
          ) : null}

          {!loading && !error && preview ? (
            <div className={cn(embeddedInDetailSurface ? "space-y-2" : "space-y-4")}>
          <div
            className={cn(
              "grid gap-3 sm:grid-cols-[1.15fr_1fr]",
              embeddedInDetailSurface &&
                "grid-cols-1 gap-4",
            )}
          >
            {quoteCard}

            <SurfaceInset className={cn(embeddedInDetailSurface ? "rounded-none border-0 border-t border-[color:var(--app-card-border-standard)] !bg-transparent p-3 shadow-none" : "p-4")}>
              <div className="space-y-1">
                <p className="text-one-caption font-normal leading-[18px] tracking-normal text-muted-foreground">
                  List comparison
                </p>
                <h3 className="ui-text-section-label">
                  {preview.list_match.in_list ? "Included on the active list" : "Not on the active list"}
                </h3>
                <p className={cn("text-sm text-muted-foreground", embeddedInDetailSurface && "text-sm leading-[21px]")}>
                  {preview.list_match.in_list
                    ? preview.list_match.company_name || preview.quote.company_name
                    : "One does not currently match this stock to the selected picks list."}
                </p>
              </div>
              {localPosition?.hasPortfolio ? (
                <p
                  data-testid="stock-preview-your-position"
                  className="mt-2 text-xs text-muted-foreground"
                >
                  <span className="font-semibold text-foreground">Your position: </span>
                  {localPosition.owned
                    ? `${localPosition.shares.toLocaleString(undefined, { maximumFractionDigits: 4 })} shares · ${formatNativeCurrency(localPosition.marketValue, quoteCurrency)}${localPosition.weightPct !== null ? ` (${localPosition.weightPct.toFixed(1)}% of portfolio)` : ""}`
                    : "Not held in your portfolio"}
                </p>
              ) : null}
              <div className={cn("flex flex-wrap gap-2", embeddedInDetailSurface ? "mt-2" : "mt-4")}>
                {plainBiasBadge ? (
                  <Badge variant="secondary">{plainBiasBadge}</Badge>
                ) : null}
                {canonicalSector ? (
                  <Badge variant="outline" data-testid="stock-preview-list-sector">
                    {canonicalSector}
                  </Badge>
                ) : null}
                {formatFcf(preview.list_match.fcf_billions) ? (
                  <Badge variant="outline">{formatFcf(preview.list_match.fcf_billions)}</Badge>
                ) : null}
              </div>
            </SurfaceInset>
          </div>

          {advisorSummary ? (
            <SurfaceInset className={cn(embeddedInDetailSurface ? "p-3" : "p-4")}>
              <div className="space-y-3">
                <div className="space-y-1">
                  <p className="text-one-caption font-normal leading-[18px] tracking-normal text-muted-foreground">
                    Your advisor shared
                  </p>
                  <h3 className="ui-text-section-label">{advisorSummary.source_label}</h3>
                  <p className="text-sm text-muted-foreground">
                    {describeAdvisorState(advisorSummary.state, advisorSummary.ticker_status)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Badge variant={advisorSummary.state === "ready" ? "secondary" : "outline"}>
                    {advisorSummary.state}
                  </Badge>
                  <Badge variant="outline">{advisorSummary.top_pick_count} top picks</Badge>
                  <Badge variant="outline">{advisorSummary.avoid_count} avoid</Badge>
                  <Badge variant="outline">{advisorSummary.screening_section_count} screening sections</Badge>
                </div>
                {advisorSummary.package_note ? (
                  <p className="text-sm text-foreground">{advisorSummary.package_note}</p>
                ) : null}
                {advisorSummary.avoid_reason ? (
                  <p className="text-xs text-muted-foreground">Avoid reason: {advisorSummary.avoid_reason}</p>
                ) : null}
              </div>
            </SurfaceInset>
          ) : null}

          <SurfaceInset className={cn(embeddedInDetailSurface ? "rounded-none border-0 !bg-transparent p-2 shadow-none" : "p-4")}>
            <div className="flex items-start gap-3">
              <span className={cn("inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] text-muted-foreground", embeddedInDetailSurface && "h-8 w-8 rounded-xl")}>
                {preview.list_match.in_list ? <SearchCheck className="h-4 w-4" /> : <BarChart3 className="h-4 w-4" />}
              </span>
              <div className="min-w-0 space-y-2">
                <p className={cn("text-sm font-medium text-foreground", embeddedInDetailSurface && "text-sm leading-[21px]")}>
                  {preview.list_match.investment_thesis || "One can launch a full analysis to generate the deeper thesis and recommendation context."}
                </p>
                <p className="text-xs text-muted-foreground">
                  Source: {selectedSource?.label || preview.list_match.label || preview.list_match.source_id}
                </p>
              </div>
            </div>
          </SurfaceInset>

          {showStartAction && onStartDebate ? (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button
                variant="none"
                effect="fade"
                onClick={onStartDebate}
                disabled={loading || starting}
              >
                {starting ? "Preparing analysis..." : "Start full analysis"}
              </Button>
            </div>
          ) : null}
        </div>
          ) : null}
        </SurfaceCardContent>
      </SurfaceCard>
    </section>
  );
}
