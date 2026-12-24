import { ClientRedirect } from "@/components/navigation/client-redirect";
import { ROUTES } from "@/lib/navigation/routes";

export default function ProfileAccessPage() {
  return <ClientRedirect to={ROUTES.CONSENTS} preserveCallbackParameters />;
}
