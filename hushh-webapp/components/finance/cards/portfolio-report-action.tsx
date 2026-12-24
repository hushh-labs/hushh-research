"use client";

import type { FinancePortfolioPresentation } from "../sharing/finance-portfolio-sharing";
import { KAI_MARKET_PATH, normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Download, Loader2, Share2 } from "@/components/icons";
import { KaiControlSurface } from "@/components/app-ui/finance-control-surface";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { PortfolioHistoryChart } from "@/components/finance/charts/portfolio-history-chart";
import type { DashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import styles from "@/components/finance/shared/finance-workspace.module.css";
import { FinanceShareFlow } from "@/components/finance/sharing/finance-share-flow";
import type { FinanceSource } from "@/lib/finance-sharing/contract";

import {
  formatSavedPortfolioMoney,
  resolveModelCurrency,
} from "@/lib/finance/market-value-format";
export function PortfolioReportAction({ model, source, period, disabled, busy, onExport, sharingSource, presentation, className }: {
  model: DashboardViewModel; source: string; period: string; disabled?: boolean; busy?: boolean; onExport: () => void;
  sharingSource?: FinanceSource; presentation?: FinancePortfolioPresentation;
  className?: string;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const [localSharing, setLocalSharing] = useState(false);
  const open = presentation ? presentation.view === "report" : localOpen;
  const sharing = presentation ? presentation.view === "share" : localSharing;
  const setOpen = (value: boolean) => presentation ? presentation.change(value ? "report" : null) : setLocalOpen(value);
  const setSharing = (value: boolean) => presentation ? presentation.change(value ? "share" : null) : setLocalSharing(value);
  const pathname = normalizeStaticExportPathname(usePathname() ?? "/");
  const params = useSearchParams();
  const active = pathname !== KAI_MARKET_PATH || params.get("tab") === "portfolio";
  const visible = open && active;
  useBackLayer(pathname, visible ? 1 : 0, () => { setOpen(false); return true; }, pathname === KAI_MARKET_PATH ? { tab: "portfolio" } : undefined);
  const portfolioCurrency = resolveModelCurrency(model);
  const money = (value: number, currency = portfolioCurrency) => formatSavedPortfolioMoney(value, currency);
  return <>
    <div className="flex items-center gap-2">
      {sharingSource ? <ShellActionSurface variant="icon" aria-label="Share Finance with connections" disabled={busy} onClick={() => setSharing(true)}><Share2 className="h-4 w-4" /></ShellActionSurface> : null}
      <ShellActionSurface
        variant="icon"
        className={className}
        aria-label="Share portfolio PDF"
        title="Share portfolio PDF"
        data-voice-control-id="share_portfolio_pdf"
        disabled={disabled || busy}
        onClick={() => setOpen(true)}
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
      </ShellActionSurface>
    </div>
    {sharingSource ? <FinanceShareFlow open={sharing && active} onOpenChange={setSharing} model={model} source={sharingSource} /> : null}
    <KaiControlSurface open={visible} onOpenChange={setOpen} title="Portfolio report" description={`${source} · ${period}`} surfaceClassName={styles.detail}
      footer={<ShellActionSurface variant="pill" disabled={busy} onClick={onExport}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}Export PDF</ShellActionSurface>}>
      <div className="space-y-5">
        <div><p className={styles.description}>Portfolio value</p><p className={styles.value}>{money(model.hero.totalValue)}</p></div>
        <p className="text-sm leading-[21px] text-muted-foreground">The report includes your current holdings, allocation and available value history. Review the details before exporting.</p>
        {model.quality.historyReady ? (
          <PortfolioHistoryChart
            data={model.history}
            height={180}
            currency={portfolioCurrency}
            formatValue={(value, compact) => formatSavedPortfolioMoney(value, portfolioCurrency, compact)}
          />
        ) : <p className={styles.description}>No value history is available for this source.</p>}
        <dl className={styles.facts}>{model.canonicalModel.positions.slice(0, 8).map(position => <div className={styles.fact} key={position.id}><dt>{position.displaySymbol || position.name}</dt><dd>{money(position.marketValue, position.currency || portfolioCurrency)}</dd></div>)}</dl>
        <p className={styles.description}>Exporting creates a file on your device. It does not publish a public link.</p>
      </div>
    </KaiControlSurface>
  </>;
}
