"use client";

import { ClientRedirect } from "@/components/navigation/client-redirect";
import { ROUTES } from "@/lib/navigation/routes";

export default function LegacyOneKaiPortfolioPerformancePage() {
  return <ClientRedirect to={ROUTES.KAI_PORTFOLIO_PERFORMANCE} preserveCallbackParameters />;
}
