// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import {
  ArrowRight,
  ChartColumnIncreasing,
  ChevronDown,
  ChevronUp,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
} from "@/components/icons";

import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import {
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/app-ui/surfaces";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { A2uiJsonObject } from "@/lib/a2ui/surface-store";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { cn } from "@/lib/utils";
import { toInvestorDecisionLabel } from "@/lib/copy/investor-language";

type RadarRow = {
  dimension?: string;
  score?: number;
  detail?: string;
};

type LoserRow = {
  symbol?: string;
  name?: string;
  market_value?: number | null;
  unrealized_gain_loss?: number | null;
  unrealized_gain_loss_pct?: number | null;
  currency?: string;
  advisor_brief_prompt?: string;
};

type PlanRow = {
  title?: string;
  detail?: string;
  priority?: string;
};

type PillarRow = {
  specialist?: string;
  stance?: string;
  summary?: string;
};

function asObjectArray<T>(value: unknown): T[] {
  return Array.isArray(value)
    ? value.filter((item): item is T => typeof item === "object" && item !== null)
    : [];
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function FinancePortfolioOptimizerCard({
  riskProfile,
  dataModel,
  onFollowUpPrompt,
}: {
  riskProfile: "conservative" | "balanced" | "growth";
  dataModel: A2uiJsonObject;
  onFollowUpPrompt?: (prompt: string) => void;
}) {
  const pathname = usePathname() || "/";
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Register open details drawer with One's canonical Back layer for Phone (390x844) & Desktop parity.
  useBackLayer(pathname, drawerOpen ? 2 : 0, () => {
    setDrawerOpen(false);
    return true;
  });

  const overallScore = asNumber(dataModel.overallScore) ?? 0;
  const currency = asString(dataModel.currency, "USD");
  const observationDate = asString(dataModel.observationDate);
  const radar = asObjectArray<RadarRow>(dataModel.healthRadar);
  const losers = asObjectArray<LoserRow>(dataModel.losers);
  const plans = asObjectArray<PlanRow>(dataModel.plans);
  const advisorBrief =
    typeof dataModel.advisorBrief === "object" && dataModel.advisorBrief !== null
      ? (dataModel.advisorBrief as Record<string, unknown>)
      : null;
  const primaryAdvisorPrompt = asString(
    advisorBrief?.prompt,
    "Find a verified financial advisor to review my portfolio allocation and rebalancing plan.",
  );
  const primaryAdvisorLabel = asString(
    advisorBrief?.label,
    "Review plan with a verified advisor",
  );

  return (
    <div className={ONE_CHAT_MUSE_CARD_CLASSNAME}>
      <SurfaceCardHeader className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ChartColumnIncreasing className="h-4 w-4 shrink-0 text-primary" aria-hidden />
            <SurfaceCardTitle className="text-base leading-tight">
              Portfolio Health &amp; Optimizer
            </SurfaceCardTitle>
            <Badge variant="secondary" className="capitalize">
              {riskProfile}
            </Badge>
          </div>
          <SurfaceCardDescription className="text-xs">
            Native {currency} snapshot
            {observationDate ? ` · Observed ${observationDate}` : ""}
          </SurfaceCardDescription>
        </div>
        <div className="flex shrink-0 items-baseline gap-1.5 rounded-lg bg-muted/60 px-3 py-1.5">
          <span className="text-2xl font-semibold tabular-nums">{Math.round(overallScore)}</span>
          <span className="text-xs text-muted-foreground">/ 100</span>
        </div>
      </SurfaceCardHeader>

      <SurfaceCardContent className="space-y-4">
        {radar.length > 0 && (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {radar.map((item, idx) => {
              const score = Math.max(0, Math.min(100, Math.round(asNumber(item.score) ?? 0)));
              return (
                <div
                  key={`${item.dimension ?? "dim"}-${idx}`}
                  className="rounded-[12px] bg-[color:color-mix(in_oklab,var(--background)_72%,transparent)] p-2.5"
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-medium">
                    <span className="break-words">{asString(item.dimension, "Metric")}</span>
                    <span className="shrink-0 tabular-nums">{score}/100</span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full",
                        score >= 70
                          ? "bg-emerald-500"
                          : score >= 45
                            ? "bg-amber-500"
                            : "bg-rose-500",
                      )}
                      style={{ width: `${score}%` }}
                    />
                  </div>
                  {item.detail ? (
                    <p className="mt-1 text-[11px] text-muted-foreground">{item.detail}</p>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {losers.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <TrendingDown className="h-3.5 w-3.5 text-rose-500" aria-hidden />
              <span>Holdings that are down</span>
            </div>
            <div className="space-y-2">
              {losers.map((holding, idx) => {
                const sym = asString(holding.symbol, "HOLDING");
                const pct = asNumber(holding.unrealized_gain_loss_pct);
                const briefPrompt = asString(
                  holding.advisor_brief_prompt,
                  `Prepare a verified financial advisor review brief for my ${sym} position.`,
                );
                return (
                  <div
                    key={`${sym}-${idx}`}
                    className="flex flex-col gap-2 rounded-[12px] bg-[color:color-mix(in_oklab,var(--background)_72%,transparent)] p-2.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-sm">{sym}</span>
                        {pct !== null ? (
                          <Badge variant="destructive" className="text-[11px] tabular-nums">
                            {pct.toFixed(1)}%
                          </Badge>
                        ) : null}
                      </div>
                      {holding.name && holding.name !== sym ? (
                        <p className="break-words text-xs text-muted-foreground">{holding.name}</p>
                      ) : null}
                    </div>
                    {onFollowUpPrompt ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="w-full shrink-0 sm:w-auto"
                        onClick={() => onFollowUpPrompt(briefPrompt)}
                      >
                        <ShieldCheck className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                        Review with advisor
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {plans.length > 0 && (
          <div className="space-y-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-between px-2 text-xs"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen((prev) => !prev)}
            >
              <span>Actionable optimization plan ({plans.length})</span>
              {drawerOpen ? (
                <ChevronUp className="h-4 w-4" aria-hidden />
              ) : (
                <ChevronDown className="h-4 w-4" aria-hidden />
              )}
            </Button>
            {drawerOpen ? (
              <div className="space-y-2 rounded-[12px] bg-[color:color-mix(in_oklab,var(--background)_72%,transparent)] p-3">
                {plans.map((step, idx) => (
                  <div key={`${step.title ?? "step"}-${idx}`} className="space-y-0.5 text-xs">
                    <div className="font-medium text-foreground">
                      {asString(step.title, "Next step")}
                    </div>
                    {step.detail ? (
                      <p className="text-muted-foreground">{step.detail}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        )}

        {onFollowUpPrompt ? (
          <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end">
            <Button
              type="button"
              size="sm"
              className="w-full sm:w-auto"
              onClick={() => onFollowUpPrompt(primaryAdvisorPrompt)}
            >
              <span>{primaryAdvisorLabel}</span>
              <ArrowRight className="ml-1.5 h-3.5 w-3.5" aria-hidden />
            </Button>
          </div>
        ) : null}
      </SurfaceCardContent>
    </div>
  );
}

const DECISION_STANCES = new Set(["buy", "hold", "watch", "reduce", "sell"]);

/** Buy, Hold or Sell for a decision stance; any other stance text is shown as written. */
function plainStance(stance: string): string {
  return DECISION_STANCES.has(stance.trim().toLowerCase())
    ? toInvestorDecisionLabel(stance).label
    : stance;
}

export function FinanceStockDecisionCard({
  ticker,
  decision,
  dataModel,
  onFollowUpPrompt,
}: {
  ticker: string;
  decision: "BUY" | "HOLD" | "REDUCE";
  dataModel: A2uiJsonObject;
  onFollowUpPrompt?: (prompt: string) => void;
}) {
  const pathname = usePathname() || "/";
  const [dossierOpen, setDossierOpen] = useState(false);

  useBackLayer(pathname, dossierOpen ? 2 : 0, () => {
    setDossierOpen(false);
    return true;
  });

  const companyName = asString(dataModel.companyName, ticker);
  const priceLabel = asString(dataModel.priceLabel);
  const changeLabel = asString(dataModel.changeLabel);
  const asOfLabel = asString(dataModel.asOfLabel);
  const summary = asString(dataModel.summary);
  const conviction = asNumber(dataModel.conviction);
  const pillars = asObjectArray<PillarRow>(dataModel.pillars);

  // Plain Buy, Hold or Sell, never the internal REDUCE value (Finance report R26).
  const decisionLabel = toInvestorDecisionLabel(decision).label;
  const badgeClass =
    decision === "BUY"
      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
      : decision === "REDUCE"
        ? "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30"
        : "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30";

  return (
    <div className={ONE_CHAT_MUSE_CARD_CLASSNAME}>
      <SurfaceCardHeader className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <TrendingUp className="h-4 w-4 shrink-0 text-primary" aria-hidden />
            <SurfaceCardTitle className="text-base leading-tight">
              {ticker}
              {companyName !== ticker ? ` · ${companyName}` : ""}
            </SurfaceCardTitle>
            <Badge variant="outline" className={cn("font-semibold", badgeClass)}>
              {decisionLabel}
            </Badge>
            {conviction !== null ? (
              <Badge variant="secondary" className="tabular-nums">
                {Math.round(conviction * 100)}% confidence
              </Badge>
            ) : null}
          </div>
          <SurfaceCardDescription className="text-xs">
            {[priceLabel, changeLabel, asOfLabel].filter(Boolean).join(" · ") ||
              "Stock analysis"}
          </SurfaceCardDescription>
        </div>
      </SurfaceCardHeader>

      <SurfaceCardContent className="space-y-3">
        {summary ? <p className="text-sm leading-relaxed text-foreground/90">{summary}</p> : null}

        {pillars.length > 0 && (
          <div className="space-y-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-between px-2 text-xs"
              aria-expanded={dossierOpen}
              onClick={() => setDossierOpen((prev) => !prev)}
            >
              <span>What each review found ({pillars.length})</span>
              {dossierOpen ? (
                <ChevronUp className="h-4 w-4" aria-hidden />
              ) : (
                <ChevronDown className="h-4 w-4" aria-hidden />
              )}
            </Button>
            {dossierOpen ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {pillars.map((pillar, idx) => (
                  <div
                    key={`${pillar.specialist ?? "spec"}-${idx}`}
                    className="rounded-[12px] bg-[color:color-mix(in_oklab,var(--background)_72%,transparent)] p-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-1 font-medium">
                      <span>{asString(pillar.specialist, "Review")}</span>
                      {pillar.stance ? (
                        <Badge variant="secondary" className="text-[10px]">
                          {plainStance(pillar.stance)}
                        </Badge>
                      ) : null}
                    </div>
                    {pillar.summary ? (
                      <p className="mt-1 text-muted-foreground">{pillar.summary}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        )}

        <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
          <span />
          {onFollowUpPrompt ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="w-full sm:w-auto"
              onClick={() =>
                onFollowUpPrompt(
                  `Compare ${ticker} against my current portfolio exposure and top sector peers.`,
                )
              }
            >
              Compare vs. my portfolio
            </Button>
          ) : null}
        </div>
      </SurfaceCardContent>
    </div>
  );
}
