"use client";

import type { PortfolioAllocationDatum } from "./portfolio-allocation-bar";
import styles from "@/components/finance/shared/finance-workspace.module.css";
import { allocateRoundedPercentages } from "@/lib/finance/allocation-rounding";
import { allocationColor } from "@/lib/finance/allocation-colors";
import { formatSavedPortfolioMoney, formatSavedPortfolioMoneyShort } from "@/lib/finance/market-value-format";
import { cn } from "@/lib/utils";

interface PortfolioAllocationBreakdownProps {
  data: PortfolioAllocationDatum[];
  totalValue: number;
  selectedName?: string | null;
  currency?: string;
  onSelectionChange: (name: string | null) => void;
}

export function PortfolioAllocationBreakdown({
  data,
  totalValue,
  selectedName,
  currency = "USD",
  onSelectionChange,
}: PortfolioAllocationBreakdownProps) {
  const money = (amount: number) => formatSavedPortfolioMoney(amount, currency);
  const moneyShort = (amount: number) => formatSavedPortfolioMoneyShort(amount, currency);
  const allocations = data.filter(({ value }) => Number.isFinite(value) && value > 0);
  const allocated = allocations.reduce((sum, { value }) => sum + value, 0);
  const hasReportedTotal = Number.isFinite(totalValue) && totalValue > 0;
  const total = hasReportedTotal ? totalValue : allocated;
  const exceedsReportedTotal = hasReportedTotal && allocated > total * 1.001;
  const denominator = exceedsReportedTotal ? allocated : total;
  const roundedPcts = allocateRoundedPercentages(
    allocations.map((item) => item.value),
    1,
    denominator,
  );
  const segments = allocations.map(({ name, value }, index) => ({
    name,
    value,
    color: allocationColor(name),
    percent: roundedPcts[index] ?? (value / denominator) * 100,
  }));

  if (segments.length === 0 || !Number.isFinite(denominator) || denominator <= 0) {
    return <p className={styles.description}>Allocation is unavailable for this source.</p>;
  }

  const selectedSegment = selectedName
    ? segments.find((segment) => segment.name === selectedName) ?? null
    : null;
  const centerValue = selectedSegment ? selectedSegment.value : denominator;
  const centerLabel = selectedSegment
    ? `${selectedSegment.name} · ${selectedSegment.percent.toFixed(1)}%`
    : exceedsReportedTotal
      ? "Gross assets"
      : hasReportedTotal
        ? "Portfolio value"
        : "Allocated value";

  const stops: string[] = [];
  let end = 0;
  for (const { name, color, value } of segments) {
    const start = end;
    end = Math.min(100, start + (value / denominator) * 100);
    const gap = segments.length === 1 ? 0 : Math.min(0.8, (end - start) / 10);
    const sliceColor =
      selectedSegment && selectedSegment.name !== name
        ? `color-mix(in srgb, ${color} 26%, var(--muted))`
        : color;
    stops.push(`${sliceColor} ${start}% ${end - gap}%`, `var(--muted) ${end - gap}% ${end}%`);
  }
  if (end < 100) stops.push(`var(--muted) ${end}% 100%`);

  return (
    <div className={styles.portfolioBreakdown}>
      <div className={cn(styles.allocationRing, styles.allocationGlow)} style={{ background: `conic-gradient(from -90deg, ${stops.join(", ")})` }}>
        <div className={styles.allocationRingCenter}>
          <strong title={money(centerValue)}>
            <span aria-hidden="true">{moneyShort(centerValue)}</span>
            <span className="sr-only">{money(centerValue)}</span>
          </strong>
          <span className={styles.description}>{centerLabel}</span>
        </div>
      </div>
      {exceedsReportedTotal ? (
        <p className={styles.description}>
          Gross holdings total {money(allocated)} before pending or margin adjustments (net portfolio {money(totalValue)}).
        </p>
      ) : null}
      <ul className={styles.breakdownRows} aria-label="Asset breakdown">
        {segments.map(({ name, value, color, percent }) => {
          const selected = selectedName === name;
          return (
            <li key={name}>
              <button
                type="button"
                className={cn(styles.breakdownRow, styles.interactiveRow, "relative isolate")}
                data-finance-selected={selected || undefined}
                aria-pressed={selected}
                onClick={() => onSelectionChange(selected ? null : name)}
              >
                <span className={styles.breakdownRowHeader}>
                  <span className={styles.breakdownCategory}>
                    <span className={styles.allocationDot} style={{ backgroundColor: color }} aria-hidden="true" />
                    {name}
                  </span>
                  <span className={styles.breakdownAmount}>{money(value)}</span>
                </span>
                <span className={styles.description}>
                  {percent.toFixed(1)}%{" "}
                  {exceedsReportedTotal
                    ? "of gross assets"
                    : hasReportedTotal
                      ? "of portfolio"
                      : "of allocated value"}
                </span>
                <span className={styles.breakdownTrack} aria-hidden="true">
                  <span style={{ width: `${Math.min(100, percent)}%`, color }} />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
