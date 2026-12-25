import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowLeft } from "../../components/icons";
import { AppPageContentRegion, AppPageShell } from "../../components/app-ui/app-page-shell";
import { KycIntroScreen } from "../../app/one/identity-verification/kyc-intro-screen";
import { unwindBackLayer } from "../../lib/navigation/back-layers";
import { ROUTES } from "../../lib/navigation/routes";

function Fixture() {
  const [stage, setStage] = useState<"intro" | "skipped" | "continued" | "dashboard">("intro");

  function handleShellBack() {
    if (unwindBackLayer(ROUTES.ONE_IDENTITY_VERIFICATION)) return;
    setStage("dashboard");
  }

  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header
        data-testid="global-top-bar"
        className="mx-auto flex h-14 w-full max-w-[54rem] items-center gap-3 px-4"
      >
        <button
          type="button"
          aria-label="Back to Dashboard"
          data-testid="shell-back-button"
          onClick={handleShellBack}
          className="inline-flex size-11 items-center justify-center rounded-full text-foreground"
        >
          <ArrowLeft className="size-5" aria-hidden="true" />
        </button>
        <span className="text-sm font-semibold">Identity verification</span>
      </header>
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
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
