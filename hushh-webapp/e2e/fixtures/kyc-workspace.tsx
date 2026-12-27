import { createRoot } from "react-dom/client";
import { AppPageContentRegion, AppPageShell } from "../../components/app-ui/app-page-shell";
import { KycWorkspaceView } from "../../app/one/identity-verification/kyc-workspace-view";

function Fixture() {
  return (
    <AppPageShell as="main" width="reading" fitContent className="bg-background text-foreground">
      <AppPageContentRegion>
        <KycWorkspaceView verifiedAt="2026-12-27T12:00:00Z" />
      </AppPageContentRegion>
    </AppPageShell>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
