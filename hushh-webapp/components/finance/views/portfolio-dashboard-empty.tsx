"use client";

import type { ComponentProps } from "react";
import { PortfolioImportView } from "./portfolio-import-view";
import { FinancePortfolioSharing } from "@/components/finance/sharing/finance-portfolio-sharing";
import financeStyles from "@/components/finance/shared/finance-workspace.module.css";

export function PortfolioDashboardEmpty({
  showSharing = true,
  ...props
}: ComponentProps<typeof PortfolioImportView> & { showSharing?: boolean }) {
  return (
    <div className={financeStyles.workspace + " mx-auto w-full min-w-0 max-w-[880px] space-y-4"}>
      <PortfolioImportView {...props} presentation="dashboard" />
      {showSharing ? <FinancePortfolioSharing hideWhenNoShares /> : null}
    </div>
  );
}
