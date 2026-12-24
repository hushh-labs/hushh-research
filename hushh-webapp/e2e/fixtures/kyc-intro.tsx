import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppPageContentRegion, AppPageShell } from "../../components/app-ui/app-page-shell";
import { KycIntroScreen } from "../../app/one/identity-verification/kyc-intro-screen";

function Fixture() {
  const [stage, setStage] = useState<"intro" | "skipped" | "continued">("intro");
  return (
    <AppPageShell as="main" width="reading" fitContent className="bg-background text-foreground">
      <AppPageContentRegion>
        {stage === "intro" ? (
          <KycIntroScreen
            onSkip={() => setStage("skipped")}
            onContinue={() => setStage("continued")}
          />
        ) : (
          <div data-testid="kyc-next-stage">{stage}</div>
        )}
      </AppPageContentRegion>
    </AppPageShell>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
