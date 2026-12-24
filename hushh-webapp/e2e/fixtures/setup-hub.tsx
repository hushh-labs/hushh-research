import React from "react";
import { createRoot } from "react-dom/client";
import { OneSetupHub } from "../../components/onboarding/setup/one-setup-hub";
import { PchpLiveKnockPreviewStep } from "../../components/onboarding/setup/pchp-live-knock-preview-step";
import { Button } from "../../packages/morphy/src/ui/button";
createRoot(document.getElementById("root")!).render(<>
  <div data-app-scroll-root="true" className="h-dvh overflow-y-auto overflow-x-hidden">
    {location.search === "?sample-request" ? <main className="mx-auto w-full max-w-[36rem] p-4"><PchpLiveKnockPreviewStep /></main> : <OneSetupHub />}
  </div>
  <div aria-hidden="true" style={{position:"fixed",top:-1000}}>
    <Button data-testid="primary-reference" variant="blue" effect="fill" size="prominent" disabled>Finish setup</Button>
  </div>
</>);
