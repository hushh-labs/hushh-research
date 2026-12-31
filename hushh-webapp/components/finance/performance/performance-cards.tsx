"use client";

import { useState } from "react";
import { KaiControlSurface } from "@/components/app-ui/finance-control-surface";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { ChevronRight } from "@/components/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import { SymbolAvatar } from "@/components/finance/shared/symbol-avatar";
import type {
  ConcentrationDatum,
  DashboardSummaryMetrics,
  GainLossBandDatum,
} from "@/components/finance/views/dashboard-data-mapper";
import type { DashboardPosition } from "@/components/finance/views/dashboard-portfolio-model";
import {
  classifyConcentration,
  concentrationSummary,
  positionsForBand,
  rankMovers,
  winnersLosers,
  type BandTone,
} from "@/lib/finance/portfolio-performance";
import { cn } from "@/lib/utils";
import { money, signedMoney, signedPercent, tone } from "./performance-strip";
import styles from "./portfolio-performance.module.css";

export function ConcentrationCard({
  data,
  label,
  currency = "USD",
}: {
  data: readonly ConcentrationDatum[];
  label: string;
  currency?: string;
}) {
  if (!data.length) return null;
  const summary = concentrationSummary(data);
  const largest = summary.largest;
  const classification = classifyConcentration(largest?.weightPct ?? null);
  const resolvedBadge =
    classification.tier !== "unknown"
      ? classification.badgeLabel
      : label && label !== "Unknown"
        ? label
        : null;
  const spreadAssessment = classification.spreadDescription;
  return (
    <SurfaceCard className={cn("min-w-0", financeStyles.detail)} aria-label="Concentration">
      <SurfaceCardContent className={cn(financeStyles.insightCard, "h-full")}>
        <p className="ui-text-section-label">
          Concentration
          {resolvedBadge ? <span className={styles.chip}>{resolvedBadge}</span> : null}
        </p>
        {largest ? (
          <p className="text-sm leading-snug text-foreground" data-testid="concentration-plain-summary">
            Your biggest holding is <strong>{data[0]?.name || largest.symbol}</strong> at{" "}
            <strong>{largest.weightPct.toFixed(1)}%</strong>, which is {spreadAssessment}.
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">Top {summary.count} holdings · {summary.topPct.toFixed(1)}% of portfolio</p>
        <div className={styles.rows}>
          {data.map((row) => (
            <div key={row.symbol} className={styles.row}>
              <Popover>
                <PopoverTrigger className={cn(styles.rowLabel, styles.concentrationName)} title={`${row.symbol} · ${row.name}`} aria-label={`Show full name for ${row.symbol}`}>
                  <span>{row.symbol}</span>
                </PopoverTrigger>
                <PopoverContent data-one-type-scale="16-14-12" align="start" className="w-auto max-w-[min(20rem,calc(100vw-2rem))] break-words text-sm">
                  <p className="font-semibold">{row.name}</p><p className="text-muted-foreground">{row.symbol}</p>
                </PopoverContent>
              </Popover>
              <span className={styles.track} aria-hidden="true">
                <span
                  className={styles.fill}
                  style={{ width: `${Math.min(100, Math.max(0, row.weightPct)).toFixed(2)}%` }}
                />
              </span>
              <span className={styles.end}>
                <span className={cn("block", styles.rowLabel, styles.number)}>{row.weightPct.toFixed(1)}%</span>
                <span className={cn("block", styles.label, styles.number)}>{money(row.marketValue, currency)}</span>
              </span>
            </div>
          ))}
        </div>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

export function WinnersLosersCard({
  bands,
  positions,
  currency = "USD",
  pricingBasisLabel,
  onOpenHolding,
}: {
  bands: readonly GainLossBandDatum[];
  positions?: readonly DashboardPosition[];
  currency?: string;
  pricingBasisLabel?: string;
  onOpenHolding?: (id: string) => void;
}) {
  const [expandedTone, setExpandedTone] = useState<BandTone | null>(null);
  const summary = winnersLosers(bands);
  if (summary.total === 0) return null;
  return (
    <SurfaceCard className={cn("min-w-0", financeStyles.detail)} aria-label="Winners and losers">
      <SurfaceCardContent className={financeStyles.insightCard}>
        <p className="ui-text-section-label">
          Winners and losers
          {pricingBasisLabel ? <span className={styles.chip} data-testid="winners-losers-basis">{pricingBasisLabel}</span> : null}
        </p>
        <p className={styles.amount}>{summary.down} down · {summary.flat} flat · {summary.up} up</p>
        <div className={styles.split} role="img" aria-label={`${summary.down} down, ${summary.flat} flat, ${summary.up} up`}>
          {summary.segments.filter((segment) => segment.count > 0).map((segment) => (
            <span key={segment.tone} className={styles[segment.tone]} style={{ flex: segment.count }} />
          ))}
        </div>
        <div className={styles.legend}>
          {summary.segments.map((segment) => {
            const matching = positions ? positionsForBand(positions, segment.tone) : [];
            const expandable = segment.count > 0 && matching.length > 0;
            const isOpen = expandable && expandedTone === segment.tone;
            return (
              <div key={segment.tone} className={styles.legendItem}>
                {expandable ? (
                  <button
                    type="button"
                    className={styles.legendButton}
                    aria-expanded={isOpen}
                    onClick={() =>
                      setExpandedTone((current) =>
                        current === segment.tone ? null : segment.tone,
                      )
                    }
                  >
                    <span><i className={cn(styles.dot, styles[segment.tone])} />{segment.label}</span>
                    <span className="inline-flex items-center gap-1.5">
                      <b>{segment.count}</b>
                      <ChevronRight
                        className={cn(
                          "size-3.5 text-muted-foreground transition-transform duration-150",
                          isOpen && "rotate-90",
                        )}
                        aria-hidden="true"
                      />
                    </span>
                  </button>
                ) : (
                  <div className={styles.legendStatic}>
                    <span><i className={cn(styles.dot, styles[segment.tone])} />{segment.label}</span>
                    <b>{segment.count}</b>
                  </div>
                )}
                {isOpen ? (
                  <div className={styles.bandList} data-testid={`winners-losers-band-${segment.tone}`}>
                    {matching.map((position) => {
                      const pct = position.gainLossPct ?? 0;
                      const gain = position.gainLoss;
                      return (
                        <button
                          key={position.id}
                          type="button"
                          className={cn(styles.bandHolding, financeStyles.interactiveRow)}
                          onClick={() => onOpenHolding?.(position.id)}
                        >
                          <SymbolAvatar
                            symbol={position.displaySymbol}
                            name={position.name}
                            size="sm"
                            loading="eager"
                            className="size-6 rounded-md"
                          />
                          <span className="min-w-0 flex-[1_1_7rem] text-left">
                            <span className="block break-words font-medium text-foreground">
                              {position.displaySymbol}
                            </span>
                            {position.name && position.name !== position.displaySymbol ? (
                              <span className="block break-words text-[11px] text-muted-foreground">
                                {position.name}
                              </span>
                            ) : null}
                          </span>
                          <span className={cn(styles.end, styles.number, "shrink-0")}>
                            <span className={cn("block font-semibold", tone(pct))}>
                              {signedPercent(pct)}
                            </span>
                            {typeof gain === "number" && Number.isFinite(gain) ? (
                              <span className="block text-[11px] text-muted-foreground">
                                {signedMoney(gain, position.currency || currency)}
                              </span>
                            ) : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

function MoverRow({
  position,
  currency = "USD",
  onOpen,
  className,
}: {
  position: DashboardPosition;
  currency?: string;
  onOpen: () => void;
  className?: string;
}) {
  const gain = position.gainLoss ?? 0;
  return (
    <button type="button" aria-haspopup="dialog" className={cn(styles.mover, financeStyles.interactiveRow, "relative isolate", className)} onClick={onOpen}>
      <SymbolAvatar symbol={position.displaySymbol} name={position.name} size="md" loading="eager" className="size-8 rounded-lg" />
      <span className="min-w-0 flex-[1_1_7rem]">
        <span className={cn("block break-words", styles.rowLabel)}>{position.displaySymbol}</span>
        {position.name && position.name !== position.displaySymbol ? <span className={cn("block break-words", styles.label)}>{position.name}</span> : null}
      </span>
      <span className={styles.end}>
        <span className={cn("block", styles.rowLabel, styles.number, tone(gain))}>{signedMoney(gain, position.currency || currency)}</span>
        {position.gainLossPct !== null ? <span className={cn("block", styles.label, styles.number)}>{signedPercent(position.gainLossPct)}</span> : null}
      </span>
    </button>
  );
}

/** One biggest gain and one biggest loss. Tapping opens the top three of each; each row opens that holding. */
export function BiggestMoversCard({
  positions,
  currency = "USD",
  pricingBasisLabel,
  onOpenHolding,
}: {
  positions: readonly DashboardPosition[];
  currency?: string;
  pricingBasisLabel?: string;
  onOpenHolding: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { gains, losses } = rankMovers(positions, 3);
  if (!gains.length && !losses.length) return null;
  const preview = [gains[0], losses[0]].filter((position): position is DashboardPosition => Boolean(position));
  const choose = (id: string) => { setOpen(false); onOpenHolding(id); };
  return (
    <>
      <SurfaceCard className={cn("min-w-0", styles.grow, financeStyles.detail)}>
        <SurfaceCardContent className={cn(financeStyles.insightCard, "h-full")}>
          <button type="button" aria-haspopup="dialog" className={styles.moversHead} onClick={() => setOpen(true)} aria-label="Biggest gain and loss: show the top three of each">
            <span className="ui-text-section-label">
              Biggest gain and loss
              {pricingBasisLabel ? <span className={styles.chip} data-testid="biggest-movers-basis">{pricingBasisLabel}</span> : null}
            </span>
            <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
          </button>
          <div className={styles.movers}>
            {preview.map((position) => <MoverRow key={position.id} position={position} currency={currency} onOpen={() => onOpenHolding(position.id)} />)}
          </div>
        </SurfaceCardContent>
      </SurfaceCard>
      <KaiControlSurface open={open} onOpenChange={setOpen} title="Biggest gains and losses" presentation="sheet" surfaceClassName={cn(financeStyles.detail, financeStyles.sheetFrame)}>
        <div className={styles.sheetSections}>
          {gains.length ? (
            <section className={styles.sheetGroup} aria-label="Gains">
              <p className={cn(styles.sheetSection, styles.positive)}>Gains</p>
              <div className={styles.sheetList}>
                {gains.map((position) => <MoverRow key={position.id} position={position} currency={currency} className={styles.sheetRow} onOpen={() => choose(position.id)} />)}
              </div>
            </section>
          ) : null}
          {losses.length ? (
            <section className={styles.sheetGroup} aria-label="Losses">
              <p className={cn(styles.sheetSection, styles.negative)}>Losses</p>
              <div className={styles.sheetList}>
                {losses.map((position) => <MoverRow key={position.id} position={position} currency={currency} className={styles.sheetRow} onOpen={() => choose(position.id)} />)}
              </div>
            </section>
          ) : null}
        </div>
      </KaiControlSurface>
    </>
  );
}

/** Statement income and fees. Only what the statement reports is shown. */
export function IncomeFeesCard({ metrics, currency = "USD" }: { metrics: DashboardSummaryMetrics; currency?: string }) {
  const tiles: Array<{ label: string; value: number }> = [];
  const add = (label: string, value: number | null) => { if (typeof value === "number" && Number.isFinite(value)) tiles.push({ label, value }); };
  add("Income", metrics.totalIncomePeriod);
  add("Income this year", metrics.totalIncomeYtd);
  add("Fees", metrics.totalFees === null ? null : -Math.abs(metrics.totalFees));
  add("Investment results", metrics.investmentGainLoss);
  add("Net deposits", metrics.netDepositsPeriod);
  if (!tiles.length) return null;
  return (
    <SurfaceCard className={cn("min-w-0", financeStyles.detail)} aria-label="Income and fees">
      <SurfaceCardContent className={cn(financeStyles.insightCard, styles.incomeLayout)}>
        <p className="ui-text-section-label">Income and fees</p>
        <dl className={styles.tiles}>
          {tiles.map((tile) => (
            <div key={tile.label}>
              <dt>{tile.label}</dt>
              <dd className={tone(tile.value)}>{tile.value === 0 ? money(0, currency) : signedMoney(tile.value, currency)}</dd>
            </div>
          ))}
        </dl>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

/** Concentration beside winners and losers plus the movers card, then income and fees. */
export function PortfolioDetailCards({ concentration, concentrationLabel, bands, positions, metrics, showStatementMetrics, currency = "USD", pricingBasisLabel, onOpenHolding }: {
  concentration: readonly ConcentrationDatum[];
  concentrationLabel: string;
  bands: readonly GainLossBandDatum[];
  positions: readonly DashboardPosition[];
  metrics: DashboardSummaryMetrics;
  showStatementMetrics: boolean;
  currency?: string;
  pricingBasisLabel?: string;
  onOpenHolding: (id: string) => void;
}) {
  return (
    <div className="space-y-3">
      <div className={styles.grid}>
        <ConcentrationCard data={concentration} label={concentrationLabel} currency={currency} />
        <div className={styles.column}>
          <WinnersLosersCard bands={bands} positions={positions} currency={currency} pricingBasisLabel={pricingBasisLabel} onOpenHolding={onOpenHolding} />
          <BiggestMoversCard positions={positions} currency={currency} pricingBasisLabel={pricingBasisLabel} onOpenHolding={onOpenHolding} />
        </div>
      </div>
      {showStatementMetrics ? <IncomeFeesCard metrics={metrics} currency={currency} /> : null}
    </div>
  );
}
