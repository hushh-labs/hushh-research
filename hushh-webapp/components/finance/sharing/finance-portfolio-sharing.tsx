"use client";

import { useCallback, useEffect, useState } from "react";
import { KAI_MARKET_PATH, normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { usePathname, useSearchParams } from "next/navigation";
import { SectionLabel } from "@/components/app-ui/typography";
import { useVoiceSurfaceActive } from "@/lib/finance/actions/voice-surface-activity";
import { Share2 } from "@/components/icons";
import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import type { DashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import type { FinanceSource } from "@/lib/finance-sharing/contract";
import { useFinanceShareContext } from "@/lib/finance-sharing/use-finance-share-context";
import { FinanceSharingService } from "@/lib/services/finance-sharing-service";
import styles from "@/components/finance/shared/finance-workspace.module.css";
import { FinanceShareFlow } from "./finance-share-flow";
import { FinanceSharingHistoryAction } from "./finance-sharing-history-action";

export type FinancePortfolioPresentation = {
  view: "share" | "advisor" | "history" | "report" | null;
  change: (view: FinancePortfolioPresentation["view"]) => void;
};

export function FinancePortfolioSharing({
  model,
  source,
  presentation,
  hideWhenNoShares = false,
}: {
  model?: DashboardViewModel;
  source?: FinanceSource;
  presentation?: FinancePortfolioPresentation;
  hideWhenNoShares?: boolean;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const hasPortfolio = Boolean(model && source);
  const { capture, ready: shareContextReady, session: shareSession } = useFinanceShareContext();
  const [hasExistingShares, setHasExistingShares] = useState<boolean | null>(
    hideWhenNoShares && !hasPortfolio ? null : true,
  );
  const open = presentation
    ? presentation.view === "share" || presentation.view === "advisor"
    : localOpen;
  const setOpen = useCallback(
    (value: boolean) =>
      presentation ? presentation.change(value ? "share" : null) : setLocalOpen(value),
    [presentation],
  );
  const pathname = normalizeStaticExportPathname(usePathname() ?? "/");
  const params = useSearchParams();
  const activeSurface = useVoiceSurfaceActive();
  const active = activeSurface && (pathname !== KAI_MARKET_PATH || params.get("tab") === "portfolio");
  useEffect(() => {
    if (!active && open) setOpen(false);
  }, [active, open, setOpen]);
  useEffect(() => {
    if (!hideWhenNoShares || hasPortfolio) {
      setHasExistingShares(true);
      return;
    }
    if (!active || !shareContextReady) {
      setHasExistingShares(false);
      return;
    }
    const ctx = capture();
    if (!ctx) {
      setHasExistingShares(false);
      return;
    }
    let cancelled = false;
    void Promise.all([
      FinanceSharingService.history(ctx, "received").catch(() => ({ items: [] })),
      FinanceSharingService.history(ctx, "outgoing").catch(() => ({ items: [] })),
    ]).then(([received, outgoing]) => {
      if (cancelled || !ctx.isCurrent()) return;
      const total = (received?.items?.length ?? 0) + (outgoing?.items?.length ?? 0);
      setHasExistingShares(total > 0);
    });
    return () => {
      cancelled = true;
    };
  }, [active, capture, hasPortfolio, hideWhenNoShares, shareContextReady, shareSession]);
  if (!active) return null;
  if (hideWhenNoShares && !hasPortfolio && !hasExistingShares) return null;
  return (
    <SurfaceCard data-testid="portfolio-sharing-card" className={`${styles.portfolioSharingCard} app-type-compact`}>
      <SurfaceCardContent className={styles.portfolioSharingBody}>
        <div className={styles.portfolioSharingHeader}>
          <span className={styles.portfolioSharingIcon} aria-hidden="true"><Share2 size={18} inheritColor /></span>
          <SectionLabel role="heading" aria-level={2}>Sharing</SectionLabel>
        </div>
        <div className={styles.portfolioSharingActions}>
          <ShellActionSurface
            variant="pill"
            disabled={!hasPortfolio}
            className={`${styles.portfolioSharingPrimary} ui-text-compact-button-label`}
            onClick={() => {
              if (hasPortfolio) setOpen(true);
            }}
          >
            Share portfolio
          </ShellActionSurface>
          <FinanceSharingHistoryAction
            label="Manage sharing"
            className="ui-text-compact-button-label"
            hasPortfolio={hasPortfolio}
            preferredSource={source}
            open={presentation ? presentation.view === "history" : undefined}
            onOpenChange={
              presentation
                ? (value) => presentation.change(value ? "history" : null)
                : undefined
            }
          />
        </div>
        {!hasPortfolio ? (
          <p role="status" className={styles.portfolioSharingStatus}>
            Add a portfolio to share.
          </p>
        ) : null}
        {model && source ? (
          <FinanceShareFlow
            open={open && active}
            onOpenChange={setOpen}
            model={model}
            source={source}
          />
        ) : null}
      </SurfaceCardContent>
    </SurfaceCard>
  );
}
