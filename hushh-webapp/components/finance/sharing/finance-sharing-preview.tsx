"use client";

import { useId } from "react";
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartTooltip, ChartTooltipContent, CHART_ANIMATION_ACTIVE, CHART_TOOLTIP_TRIGGER } from "@/components/ui/chart";
import type { FinanceProjection } from "@/lib/finance-sharing/contract";
import styles from "./finance-sharing.module.css";

import { allocateRoundedPercentages } from "@/lib/finance/allocation-rounding";
import { formatSavedPortfolioMoney } from "@/lib/finance/market-value-format";
const colors = ["var(--app-accent)", "var(--app-indigo)", "#30b0c7", "var(--app-warning)", "var(--app-purple)", "var(--app-success)"];
const percent = (value: number) => `${value.toFixed(1)}%`;

/** Renders the already filtered recipient object. Never receives the owner's model. */
export function FinanceSharingPreview({ projection, section, compact = false }: { projection: FinanceProjection; section?: "portfolio" | "allocation" | "stocks"; compact?: boolean }) {
  const chartId = `finance-share-${useId().replace(/:/g, "")}`;
  // Keep shared portfolio amounts in their recorded statement currency.
  const money = (value: number, currency = "USD") => formatSavedPortfolioMoney(value, currency);
  const performance = projection.performance;
  const displayAllocation = projection.allocation
    ? (() => {
        const rounded = allocateRoundedPercentages(
          projection.allocation.map((row) => Math.max(0, row.percent)),
          1,
        );
        return projection.allocation.map((row, idx) => ({
          ...row,
          percent: rounded[idx] ?? row.percent,
        }));
      })()
    : undefined;
  const formatValue = (value: number) => performance?.unit === "USD" ? money(value) : percent(value);
  return <div className={compact ? styles.compactSections : styles.section}>
    {performance && compact && (!section || section === "portfolio") ? <section className={styles.group} aria-label="Shared performance">
      <h3 className="text-sm font-semibold">Performance</h3>
      {performance.total ? <div className={styles.row}><span>Value</span><span className={styles.value}>{money(performance.total.value, performance.total.currency)}</span></div> : null}
      <div className={styles.row}><span className="text-muted-foreground">Change</span><span className="tabular-nums">{performance.balanceChangePct === null ? "Unavailable" : `${performance.balanceChangePct > 0 ? "+" : ""}${percent(performance.balanceChangePct)}`}</span></div>
    </section> : null}
    {performance && !compact && (!section || section === "portfolio") ? <section className={styles.group} aria-label="Shared performance">
      <h3 className="text-sm font-semibold">Performance</h3>
      {performance.total ? <p className={styles.value}>{money(performance.total.value, performance.total.currency)}</p> : null}
      <p className="mt-1 text-sm tabular-nums">{performance.balanceChangePct === null ? "Change unavailable" : `${performance.balanceChangePct > 0 ? "+" : ""}${percent(performance.balanceChangePct)} over the period`}</p>
      {performance.history.length >= 2 ? <ChartContainer config={{ value: { label: performance.unit === "USD" ? "USD" : "Balance change", color: colors[0] } }} className="mt-5 aspect-auto h-[180px] w-full">
        <AreaChart data={performance.history} accessibilityLayer margin={{ left: 0, right: 0, top: 8, bottom: 0 }}>
          <defs><linearGradient id={chartId} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={colors[0]} stopOpacity={.22} /><stop offset="100%" stopColor={colors[0]} stopOpacity={.01} /></linearGradient></defs>
          <CartesianGrid vertical={false} strokeDasharray="3 4" />
          <XAxis dataKey="date" tickLine={false} axisLine={false} minTickGap={48} tickFormatter={date => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", ...(String(date).length === 10 ? { timeZone: "UTC" } : {}) }).format(new Date(date))} />
          <YAxis orientation="right" width={60} tickCount={3} tickLine={false} axisLine={false} tickFormatter={formatValue} domain={["auto", "auto"]} />
          <ChartTooltip trigger={CHART_TOOLTIP_TRIGGER} content={<ChartTooltipContent formatter={value => formatValue(Number(value))} />} />
          <Area dataKey="value" type="linear" stroke={colors[0]} strokeWidth={2} fill={`url(#${chartId})`} isAnimationActive={CHART_ANIMATION_ACTIVE} />
        </AreaChart>
      </ChartContainer> : <p className={`${styles.caption} mt-4`}>No history</p>}
    </section> : null}
    {displayAllocation && compact && (!section || section === "allocation") ? <section className={styles.group} aria-label="Shared allocation">
      <h3 className="mb-2 text-sm font-semibold">Allocation</h3>
      <div className={styles.bar} aria-hidden="true">{displayAllocation.map((row, i) => <span key={row.name} style={{ width: `${Math.max(0, row.percent)}%`, background: colors[i % colors.length] }} />)}</div>
      {displayAllocation.map((row, i) => <div key={row.name} className={styles.row}><span className="flex items-center gap-2"><span className="h-2 w-2 rounded-full" style={{ background: colors[i % colors.length] }} />{row.name}</span><span className="text-right tabular-nums">{percent(row.percent)}{row.amount ? ` · ${money(row.amount.value, row.amount.currency)}` : ""}</span></div>)}
      {projection.sectors?.length ? <details className={styles.compactDetails}><summary>Show {projection.sectors.length} equity {projection.sectors.length === 1 ? "sector" : "sectors"}</summary>{projection.sectors.map(row => <div key={row.name} className={styles.row}><span>{row.name}</span><span className="tabular-nums">{percent(row.percent)}</span></div>)}</details> : null}
    </section> : null}
    {displayAllocation && !compact && (!section || section === "allocation") ? <section className={styles.group} aria-label="Shared allocation">
      <h3 className="mb-4 text-sm font-semibold">Allocation</h3>
      <div className={styles.bar} aria-hidden="true">{displayAllocation.map((row, i) => <span key={row.name} style={{ width: `${Math.max(0, row.percent)}%`, background: colors[i % colors.length] }} />)}</div>
      {displayAllocation.map((row, i) => <div key={row.name} className={styles.row}><span className="flex items-center gap-2"><span className="h-2 w-2 rounded-full" style={{ background: colors[i % colors.length] }} />{row.name}</span><span className="text-right tabular-nums">{row.amount ? <>{money(row.amount.value, row.amount.currency)}<br /></> : null}{percent(row.percent)}</span></div>)}
      {projection.sectors?.length ? <div className="mt-4"><p className={styles.caption}>Equity sectors</p>{projection.sectors.map(row => <div key={row.name} className={styles.row}><span>{row.name}</span><span className="tabular-nums">{percent(row.percent)}</span></div>)}</div> : null}
    </section> : null}
    {projection.holdings && (!section || section === "stocks") ? <section className={styles.group} aria-label={projection.schema === "finance-share-v2" ? "Positions in the selected source" : "Shared stocks"}><h3 className="text-sm font-semibold">{projection.schema === "finance-share-v2" ? "Positions in the selected source" : "Selected stocks"}</h3>
      {!projection.holdings.length ? <p className={styles.caption}>No positions</p> : null}
      {projection.holdings.map((row, index) => <div key={`${row.symbol}-${index}`} className={styles.row}><div><p className="font-semibold">{row.symbol}</p><p className={styles.caption}>{row.name}</p>{"assetType" in row && row.assetType ? <p className={styles.caption}>{row.assetType}</p> : null}{"sector" in row && row.sector ? <p className={styles.caption}>Sector: {row.sector}</p> : null}{"isCashEquivalent" in row ? <p className={styles.caption}>{row.isCashEquivalent ? "Cash equivalent" : "Non-cash position"}</p> : null}{"quantity" in row && row.quantity !== undefined ? <p className={styles.caption}>{row.quantity.toLocaleString()} {projection.schema === "finance-share-v2" ? "units" : "shares"}</p> : null}</div><div className="text-right tabular-nums">{row.amount ? <p>{money(row.amount.value, row.amount.currency)}</p> : null}<p>{percent(row.weightPct)} weight</p>{"costBasis" in row && row.costBasis ? <p className={styles.caption}>Cost basis {money(row.costBasis.value, row.costBasis.currency)}</p> : null}{"price" in row && row.price ? <p className={styles.caption}>Price {money(row.price.value, row.price.currency)}</p> : null}{"gainLoss" in row && row.gainLoss ? <p className={styles.caption}>{money(row.gainLoss.value, row.gainLoss.currency)} unrealized</p> : null}{row.gainLossPct !== null ? <p className={styles.caption}>{percent(row.gainLossPct)} unrealized</p> : null}</div></div>)}
    </section> : null}
    {projection.schema === "finance-share-v2" && (!section || section === "portfolio") ? <p className={`${styles.caption} ${styles.footnote}`}>Cash balance: {projection.cashBalance ? money(projection.cashBalance.value, projection.cashBalance.currency) : "Unavailable"}</p> : null}
    {projection.note !== undefined && (!section || section === "portfolio") ? <section className={styles.group} aria-label="Shared note"><h3 className="mb-2 text-sm font-semibold">Note</h3><p className="whitespace-pre-wrap break-words text-sm leading-[21px]">{projection.note || "No note"}</p></section> : null}
    {(!section || section === "portfolio") ? <p className={`${styles.caption} ${styles.footnote}`}>{projection.source === "statement" ? "Brokerage statement" : "Linked account"}{projection.sourcePeriod ? ` · ${projection.sourcePeriod}` : ""}</p> : null}
    {section === "allocation" && !projection.allocation ? <p className={`${styles.caption} ${styles.footnote}`}>Not shared</p> : null}
    {section === "stocks" && !projection.holdings ? <p className={`${styles.caption} ${styles.footnote}`}>Not shared</p> : null}
  </div>;
}
