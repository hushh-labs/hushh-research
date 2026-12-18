"use client";

import { ClientRedirect } from "@/components/navigation/client-redirect";
import { ROUTES } from "@/lib/navigation/routes";

export default function LegacyOneKaiPortfolioAnalysisPage() {
  return <ClientRedirect to={ROUTES.KAI_PORTFOLIO_ANALYSIS} preserveCallbackParameters />;
}
