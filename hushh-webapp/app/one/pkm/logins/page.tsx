import { ClientRedirect } from "@/components/navigation/client-redirect";
import { buildOneVaultRoute } from "@/lib/navigation/routes";

/** Old bookmarks lead to the canonical Vault & Secrets logins tab. */
export default function LegacyWebsiteLoginsPage() {
  return <ClientRedirect to={buildOneVaultRoute("logins")} />;
}
