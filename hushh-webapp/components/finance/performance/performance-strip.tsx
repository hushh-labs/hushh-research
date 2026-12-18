"use client";

import type { CSSProperties, ReactNode } from "react";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";
import type { SinceBought } from "@/lib/finance/portfolio-performance";
import styles from "./portfolio-performance.module.css";

import {
  formatSavedPortfolioMoney,
  formatSavedPortfolioMoneyWhole,
} from "@/lib/finance/market-value-format";
export const money = (value: number, currency = "USD") =>
  formatSavedPortfolioMoneyWhole(value, currency);
export const signedMoney = (value: number, currency = "USD") =>
  `${value < 0 ? "−" : "+"}${formatSavedPortfolioMoneyWhole(Math.abs(value), currency)}`;
export const signedPercent = (value: number) => `${value < 0 ? "−" : "+"}${Math.abs(value).toFixed(1)}%`;
export const tone = (value: number) => (value < 0 ? styles.negative : value > 0 ? styles.positive : undefined);

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.stat}>
      <p className={styles.label}>{label}</p>
      <p className={styles.amount}>{children}</p>
    </div>
  );
}

/** Value, change since purchase, invested and cash on one line. A stat with no value is left out. */
export function PerformanceStrip({ value, sinceBought, invested, cash, currency = "USD", formatValue }: {
  value: number | null;
  sinceBought: SinceBought | null;
  invested: number | null;
  cash: number | null;
  period: string;
  currency?: string;
  formatValue?: (value: number) => string;
}) {
  const stats = [
    value !== null ? <Stat key="value" label="Portfolio value">{formatValue ? formatValue(value) : formatSavedPortfolioMoney(value, currency)}</Stat> : null,
    sinceBought ? (
      <Stat key="since" label="Since you bought">
        <span className={tone(sinceBought.gain)}>
          {formatValue ? `${sinceBought.gain < 0 ? "−" : "+"}${formatValue(Math.abs(sinceBought.gain))}`
            : signedMoney(sinceBought.gain, currency)}
          {sinceBought.pct !== null ? ` · ${signedPercent(sinceBought.pct)}` : ""}
        </span>
        {sinceBought.eligible > 0 && sinceBought.covered < sinceBought.eligible ? (
          <span className={`${styles.label} mt-0.5 block font-normal`}>
            Covers {sinceBought.covered} of {sinceBought.eligible} investments
          </span>
        ) : null}
      </Stat>
    ) : null,
    invested !== null ? <Stat key="invested" label="Invested">{formatValue ? formatValue(invested) : money(invested, currency)}</Stat> : null,
    cash !== null ? <Stat key="cash" label="Cash">{formatValue ? formatValue(cash) : money(cash, currency)}</Stat> : null,
  ].filter(Boolean);
  return (
    <SurfaceCard data-testid="performance-strip" className={financeStyles.detail}>
      <SurfaceCardContent className="p-4">
        <div className={styles.strip} style={{ "--stats": stats.length } as CSSProperties}>{stats}</div>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}
