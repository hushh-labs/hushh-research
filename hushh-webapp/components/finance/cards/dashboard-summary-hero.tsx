"use client";

import { ArrowUpRight, ArrowDownRight } from "@/components/icons";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@hushh/morphy/ui/card";
import { Icon } from "@hushh/morphy/ui";

import { formatSavedPortfolioMoney as formatCurrency } from "@/lib/finance/market-value-format";
function formatChange(value: number): string {
  const sign = value >= 0 ? "+" : "-";
  return `${sign}${formatCurrency(Math.abs(value))}`;
}

function normalizeRiskLabel(value?: string): string {
  if (!value) return "Balanced";
  const normalized = value.trim().toLowerCase();
  if (normalized === "conservative" || normalized === "careful") return "Careful";
  if (normalized === "moderate" || normalized === "balanced") return "Balanced";
  if (normalized === "aggressive" || normalized === "growth" || normalized === "growth-oriented") {
    return "Growth-oriented";
  }
  return "Balanced";
}

interface DashboardSummaryHeroProps {
  totalValue: number;
  netChange: number;
  changePct: number;
  holdingsCount: number;
  riskLabel?: string;
  brokerageName?: string;
  periodLabel?: string;
  periodRange?: string;
  beginningBalance?: number;
}

export function DashboardSummaryHero({
  totalValue,
  netChange,
  changePct,
  holdingsCount,
  riskLabel,
  brokerageName,
  periodLabel = "Past Month",
  periodRange,
  beginningBalance,
}: DashboardSummaryHeroProps) {
  const positive = netChange >= 0;

  return (
    <Card variant="none" effect="glass" preset="hero" glassAccent="soft">
      <CardContent className="space-y-4 p-5 sm:p-6">
        <div className="space-y-2 text-center">
          <p className="text-sm font-medium text-muted-foreground">Total portfolio value</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Badge className="rounded-full bg-muted px-2.5 py-1 text-one-action font-medium uppercase tracking-[0.14em] text-muted-foreground">
              Risk: {normalizeRiskLabel(riskLabel)}
            </Badge>
            <Badge className="rounded-full bg-muted px-2.5 py-1 text-one-action font-medium uppercase tracking-[0.14em] text-muted-foreground">
              Holdings: {holdingsCount}
            </Badge>
            {brokerageName && (
              <Badge className="rounded-full bg-muted px-2.5 py-1 text-one-action font-medium uppercase tracking-[0.14em] text-muted-foreground">
                {brokerageName}
              </Badge>
            )}
          </div>
          <h2 className="text-[28px] font-medium leading-tight tracking-normal sm:text-[32px]">{formatCurrency(totalValue)}</h2>
          <div className="flex items-center justify-center gap-2 text-sm">
            <span className={positive ? "inline-flex items-center font-medium text-emerald-600 dark:text-emerald-400" : "inline-flex items-center font-medium text-rose-500 dark:text-rose-400"}>
              <Icon icon={positive ? ArrowUpRight : ArrowDownRight} size="sm" className="mr-1" />
              {formatChange(netChange)} ({changePct >= 0 ? "+" : ""}
              {changePct.toFixed(2)}%)
            </span>
            <span className="text-muted-foreground">•</span>
            <span className="font-medium text-muted-foreground">{periodLabel}</span>
          </div>
        </div>

        <div className="rounded-xl border border-border/60 bg-muted/40 p-3 text-center">
          <div className="space-y-1">
            <p className="text-sm font-medium">{periodRange ?? "Current Statement Period"}</p>
            {typeof beginningBalance === "number" && (
              <p className="text-xs text-muted-foreground">
                Beginning Balance: <span className="font-medium text-foreground">{formatCurrency(beginningBalance)}</span>
              </p>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
