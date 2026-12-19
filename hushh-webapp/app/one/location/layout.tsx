import type { ReactNode } from "react";
import { LocationTypographyProvider } from "@/components/one-location/redesign/location-typography";
import { PausedCapabilityRedirect } from "@/components/onboarding/paused-capability-redirect";
import { ROUTES } from "@/lib/navigation/routes";
import { isOneCapabilityEnabled } from "@/lib/onboarding/one-capabilities";

export default function LocationLayout({ children }: { children: ReactNode }) {
  if (!isOneCapabilityEnabled("location")) {
    return <PausedCapabilityRedirect href={ROUTES.ONE_HOME} label="Opening One…" />;
  }
  return <LocationTypographyProvider>{children}</LocationTypographyProvider>;
}
