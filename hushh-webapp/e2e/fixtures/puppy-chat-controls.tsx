import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { PuppyComposer, PuppyControlRibbon } from "../../components/agent/puppy-chat-controls";
import { startFramePacingProbe } from "../../lib/perf/frame-pacing";
import { PuppyMachineSheet } from "../../components/agent/puppy-resource-monitor";
import { PuppyLocalControls } from "../../components/agent/puppy-local-controls";
import { PuppyRemoteModelPicker } from "../../components/agent/puppy-remote-model-picker";
import { AgentDockPortal, AgentDockProvider, AgentDockVoiceBoundary } from "../../components/agent/agent-dock";
import { AgentBarSurface, RetainedAgentBar } from "../../components/agent/agent-bar-surface";

import { PrivatePuppyInferencePanel } from "../../components/agent/private-puppy-inference-panel";
import { ModelRuntimeCombobox } from "@/components/agent/model-runtime-combobox";
import { PuppyMenuModels } from "../../components/agent/puppy-menu-models";
import { createPuppyModelMenu } from "../../lib/agent/puppy-model-menu";

const cloud = { user_id: "layout-owner", source: "owner_pod" as const, selected_model: null, effective_model: "gemini-helium",
  verification: "previously_verified" as const, choices: ["Gemini Helium", "Gemini 4 Hydrogen"].map((label, index) => ({
    model_id: label.toLowerCase().replaceAll(" ", "-"), label, is_default: !index, is_active: !index })) };

/** Render the real saved transcript and portalled controls against both header sizes. */
function MainChat() {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [back, setBack] = useState(false);
  const [menu] = useState(createPuppyModelMenu);
  const [surface, setSurface] = useState<"one" | "puppy">(location.hash.includes("from=one") ? "one" : "puppy");
  const puppy = surface === "puppy";
  if (back) return <div>Cloud chat restored</div>;
  const compact = location.hash === "#compact";
  const model = "qwen/qwen4-35b-a3b";
  return <section data-one-chat-split-section="true" data-agent-surface-mode="puppy" data-chat-header-layout={compact ? "compact" : "portrait"} data-one-chat-surface
    className="relative flex h-dvh min-h-0 flex-col overflow-hidden">
    <div data-one-centered-header={compact ? undefined : "true"} data-agent-header-layout={compact ? "compact" : "portrait"}
      className="agent-chat-header relative z-[540] flex h-[var(--agent-chat-header-height)] shrink-0 items-center justify-between gap-3 px-[var(--agent-chat-header-inline-gutter)] pt-[var(--agent-chat-header-safe-top)]">
      <div className="size-9" />
      <div data-agent-chat-header-region="identity" className="flex min-w-0 flex-1 items-center gap-3 overflow-x-clip">
        <div data-agent-chat-brand-tile className="grid size-11 shrink-0 place-items-center" />
        <div data-agent-chat-identity-pill="true"><div data-profile-role="label" className="truncate text-base font-semibold leading-5">Puppy One</div></div>
      </div>
      <div data-agent-chat-header-region="actions" className="flex shrink-0 items-center gap-2">
        <div className="size-9" />
      </div>
    </div>
    {/* One's sheet holds the picker in the app. Only its row is mounted here. */}
    <div data-testid="one-sheet-model-row" className="absolute right-0 top-1/2 z-[1] w-full max-w-[430px] px-5">
        <ModelRuntimeCombobox
          surface={surface}
          preference={location.hash.includes("from=one") ? cloud : null}
          saving={false}
          puppyLive
          puppyState={location.hash === "#pairing" ? "unlinked" : location.hash.includes("offline=1") ? "quiet" : "live"}
          onSurfaceChange={setSurface}
          onModelChange={() => {}}
          onPuppyHost={setHost}
          puppyModels={menu}
        />
    </div>
    <AgentDockProvider>
      {!puppy && <PuppyMenuModels menu={menu} onScreen={false} hushhId="layout-pod" deviceId="layout-device"
        vaultOwnerToken="layout-only" machine="your computer" machineState="live" />}
      <PrivatePuppyInferencePanel active={puppy} sharedDock pickerHost={host} modelMenu={menu} onReturnToCloud={() => setBack(true)} initialModel={{ model, catalogVersion: "fixture" }}
        saved={{ owner: { ownerId: "layout-owner", epoch: 1, vaultKey: "layout-only" }, revision: 1, onSaved() {},
          initialTurns: location.hash === "#pairing" ? [] : [
            { id: "u", role: "user", text: "hey" },
            { id: "a", role: "assistant", text: "Hey there! What can I help you with?", thinking: "A short greeting", thoughtMs: 3000, model },
          ] }} />
      <div className="absolute inset-x-0 bottom-0 mx-auto w-full max-w-[var(--app-bottom-shell-max-width)]">
        <AgentDockVoiceBoundary><RetainedAgentBar><AgentBarSurface>One</AgentBarSurface></RetainedAgentBar></AgentDockVoiceBoundary>
      </div>
    </AgentDockProvider>
  </section>;
}

function Fixture() {
  useEffect(() => {
    const probe = startFramePacingProbe({ hud: false });
    probe.setRoute("/one/puppy", "");
    return () => probe.stop();
  }, []);
  const [sent, setSent] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [onDevice, setOnDevice] = useState(true);
  if (["#main", "#compact", "#pairing"].includes(location.hash.split("?")[0]!)) return <MainChat />;
  return <main data-one-chat-surface className="mx-auto flex h-dvh min-h-0 w-full max-w-[var(--app-bottom-shell-max-width)] flex-col px-3 sm:px-5">
    {location.hash === "#local" ? <PuppyLocalControls active connected currentModel="google/gemma-4-12b"
      pill={{ live: true, pending: false, label: "google/gemma-4-12b" }} onDevice={onDevice}
      onTogglePin={() => setOnDevice(value => !value)} onApplied={() => {}} accessory={<PuppyMachineSheet ribbon />} /> : <PuppyControlRibbon accessory={<PuppyMachineSheet ribbon />}>
      <PuppyRemoteModelPicker hushhId="synthetic-owner" deviceId="synthetic-device"
        vaultOwnerToken="synthetic-fixture" chatModel={selected} busy={false} hasTurns={false}
        machine="a computer with a long reported name" machineState="live"
        lastKnownModel="google/gemma-4-12b" onChatModel={model => setSelected(model)} onGlobalModel={() => {}} />
    </PuppyControlRibbon>}
    <div data-testid="transcript" className="min-h-0 flex-1 overflow-y-auto py-4">
      {Array.from({ length: 30 }, (_, index) => <p key={index}>Synthetic conversation line {index + 1}</p>)}
      <output data-testid="sent-count">{sent}</output>
    </div>
    <AgentDockProvider>
      <AgentDockPortal enabled visible>
        <PuppyComposer embedded busy={false} stopping={false} disabled={false} onSend={() => setSent(value => value + 1)} onStop={() => {}} />
      </AgentDockPortal>
      <AgentDockVoiceBoundary><RetainedAgentBar><AgentBarSurface><button>Talk to One</button></AgentBarSurface></RetainedAgentBar></AgentDockVoiceBoundary>
    </AgentDockProvider>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
