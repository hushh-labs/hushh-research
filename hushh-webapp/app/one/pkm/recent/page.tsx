import { ClientRedirect } from "@/components/navigation/client-redirect";
import { ROUTES } from "@/lib/navigation/routes";

/** Old bookmarks lead to the canonical Memory workspace. */
export default function LegacyPkmRecentPage() {
  return <ClientRedirect to={ROUTES.PKM} />;
}
