"use client";

import { ClientRedirect } from "@/components/navigation/client-redirect";
import { buildKaiMarketRoute } from "@/lib/navigation/routes";

/** Convenience entry that routes directly into the Portfolio tab. */
export default function FinancePortfolioPage() {
  return <ClientRedirect to={buildKaiMarketRoute("portfolio")} />;
}
