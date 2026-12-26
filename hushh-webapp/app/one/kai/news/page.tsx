"use client";

import { ClientRedirect } from "@/components/navigation/client-redirect";
import { ROUTES } from "@/lib/navigation/routes";

/** Compatibility-only alias. Redirects legacy /one/kai/news to /one/finance/news. */
export default function LegacyOneKaiNewsPage() {
  return <ClientRedirect to={ROUTES.KAI_NEWS} preserveCallbackParameters />;
}
