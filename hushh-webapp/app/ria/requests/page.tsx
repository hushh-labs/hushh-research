"use client";

import { ClientRedirect } from "@/components/navigation/client-redirect";
import { buildRiaConsentManagerHref } from "@/lib/consent/consent-sheet-route";
import { ROUTES } from "@/lib/navigation/routes";
import { usePersonaState } from "@/lib/persona/persona-context";

export default function RiaRequestsCompatibilityPage() {
  const { riaCapability, loading } = usePersonaState();
  if (loading) return null;
  if (riaCapability === "setup") {
    return <ClientRedirect to={ROUTES.RIA_ONBOARDING} />;
  }
  return <ClientRedirect to={buildRiaConsentManagerHref("pending")} />;
}
