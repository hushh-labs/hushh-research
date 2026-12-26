"use client";

import { ClientRedirect } from "@/components/navigation/client-redirect";
import { ROUTES } from "@/lib/navigation/routes";

/** Compatibility-only alias. Redirects legacy /one/kai/import to /one/finance/import. */
export default function LegacyOneKaiImportPage() {
  return <ClientRedirect to={ROUTES.KAI_IMPORT} preserveCallbackParameters />;
}
