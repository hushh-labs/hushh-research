"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";

import { ClientRedirect } from "@/components/navigation/client-redirect";
import { buildKaiMarketRoute, type KaiMarketTab } from "@/lib/navigation/routes";

function resolveLegacyKaiTab(rawTab: string | null): KaiMarketTab {
  const normalized = String(rawTab || "").trim().toLowerCase();
  if (normalized === "portfolio" || normalized === "optimize") return "portfolio";
  if (normalized === "analysis" || normalized === "stocks") return "analysis";
  return "market";
}

function LegacyOneKaiRedirect() {
  const searchParams = useSearchParams();
  const targetTab = resolveLegacyKaiTab(searchParams.get("tab"));
  return (
    <ClientRedirect
      to={buildKaiMarketRoute(targetTab, Object.fromEntries(searchParams.entries()))}
    />
  );
}

/** Compatibility-only alias. Redirects legacy /one/kai URLs to /one/finance. */
export default function LegacyOneKaiPage() {
  return (
    <Suspense fallback={null}>
      <LegacyOneKaiRedirect />
    </Suspense>
  );
}
