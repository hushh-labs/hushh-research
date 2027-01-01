"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { FullscreenFlowShell } from "@/components/app-ui/fullscreen-flow-shell";
import { AgentOneOnboardingFlow } from "@/components/onboarding/agent-one-intro";
import { ModelScreen, StartScreen } from "@/components/one-ui/screens/desktop/LocalStart";
import { startLocal } from "@/lib/desktop/local-principal";
import { modelsUnavailable } from "@/lib/desktop/models";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";

/** Terms and Privacy open as pages of their own. Coming back from them skips the welcome. */
let welcomed = false;

/** The first screens of the desktop app: welcome, then Start Local. */
export function LocalStart() {
  const [step, setStep] = useState<"welcome" | "choose">(welcomed ? "choose" : "welcome");
  const router = useRouter();
  const [state, setState] = useState<"ready" | "starting" | "failed">("ready");

  function choose() {
    welcomed = true;
    setStep("choose");
  }

  useBackLayer(ROUTES.HOME, step === "choose" ? 1 : 0, () => {
    setStep("welcome");
    return true;
  });

  async function start() {
    setState("starting");
    try {
      await startLocal();
    } catch {
      setState("failed");
    }
  }

  return (
    <FullscreenFlowShell width="expanded" style={{ maxWidth: "none" }} data-testid="local-start">
      {step === "welcome" ? (
        <AgentOneOnboardingFlow step={0} onStep={choose} onFinish={choose} />
      ) : (
        <div className="fixed inset-0 z-10 overflow-y-auto overflow-x-hidden bg-[#faf6f0]">
          <StartScreen
            unavailable={modelsUnavailable()}
            busy={state === "starting"}
            failed={state === "failed"}
            termsHref={ROUTES.TERMS}
            privacyHref={ROUTES.PRIVACY}
            onBack={() => setStep("welcome")}
            onSignIn={() => router.push(ROUTES.LOGIN)}
            onStartLocal={() => void start()}
          />
        </div>
      )}
    </FullscreenFlowShell>
  );
}

/** The local profile is there but can't be read. One never replaces it, because the vault belongs to it. */
export function LocalStartProblem({ onRetry }: { onRetry: () => void }) {
  return (
    <FullscreenFlowShell width="expanded" style={{ maxWidth: "none" }} data-testid="local-start-problem">
      <div className="fixed inset-0 z-10 overflow-y-auto overflow-x-hidden bg-[#faf6f0]">
        <ModelScreen
          title="One couldn’t open"
          text="Something on this computer is stopping One from reading your local profile. Nothing was deleted."
          models={[]}
          main={{ label: "Try again", onClick: onRetry }}
        />
      </div>
    </FullscreenFlowShell>
  );
}
