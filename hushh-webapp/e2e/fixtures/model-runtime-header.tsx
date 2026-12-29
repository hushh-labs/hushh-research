import { Loader2 } from "@/components/icons";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ModelRuntimeCombobox } from "@/components/agent/model-runtime-combobox";
import type { AGENT_SURFACE_SOURCE } from "./agent-surface-source";

type Surface = "one" | "puppy";
type Projection = {
  name: string;
  subtitle: string;
  centered: boolean;
  oneComposerHidden: string;
  oneTranscriptHidden: string;
  puppyHidden: string;
};

const root = document.getElementById("screen")!;
const { header, welcome, puppy, oneComposer, plans, variant } = JSON.parse(root.dataset.fixture!) as
  typeof AGENT_SURFACE_SOURCE & {
    plans: Record<Surface, Projection>;
    variant: {
      canPickOneModel: boolean;
      welcomeName?: string;
      workingSubtitle?: string;
      unlinked?: boolean;
      offline?: boolean;
    };
  };
const models = [
  { model_id: "gemini-helium", label: "Gemini Helium", is_default: true },
  { model_id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", is_default: false },
];

function HeaderFixture() {
  const [surface, setSurface] = useState<Surface>("one");
  const [visited, setVisited] = useState(false);
  const [model, setModel] = useState(models[0]!.model_id);
  const plan = plans[surface];
  const subtitle = variant.workingSubtitle ?? plan.subtitle;
  const artwork = header.centered.artwork;
  const local = surface === "puppy";
  return (
    <section
      data-one-chat-split-section={variant.welcomeName !== undefined ? "true" : undefined}
      data-agent-surface-mode={surface}
      data-chat-header-layout={plan.centered ? "portrait" : "compact"}
      data-cloud-model={model}
      className="relative flex h-dvh min-w-0 flex-col overflow-hidden"
    >
      <div
        data-testid="agent-header"
        data-agent-header-layout={plan.centered ? "portrait" : "compact"}
        data-one-centered-header={plan.centered ? "true" : undefined}
        className={header.containerClass}
      >
        <button data-testid="history-button" aria-label="Open chat history" className={header.historyClass} />
        <div data-agent-chat-header-region="identity" data-testid="agent-identity" className={header.identityClass}>
          <div data-agent-chat-brand-tile data-testid="agent-brand-tile" className={header.brandTileClass}>
            <button
              data-agent-chat-one-profile-trigger
              data-testid="one-profile-button"
              aria-label={local ? "Open Puppy One and agent controls" : "Open One profile"}
              className={`inline-flex items-center justify-center ${header.centered.profileTriggerClass}`}
            >
              <div className={artwork.containerClass}>
                {/* eslint-disable-next-line @next/next/no-img-element -- test fixture needs the plain element it measures. */}
                <img data-testid="one-artwork" data-one-presence-artwork={variant.workingSubtitle ? "working" : undefined}
                  src={variant.workingSubtitle ? "/one-presence/poster/compact/working.png" : undefined} alt="" width="64" height="64" className={artwork.className} />
              </div>
            </button>
          </div>
          <div data-agent-chat-identity-pill="true" className="min-w-0">
            <div data-testid="agent-name" data-profile-role={header.nameRole} className={header.nameClass}>{plan.name}</div>
            {subtitle && <p data-testid="agent-subtitle" className={header.subtitleClass}><span className="flex min-w-0 items-center gap-1">
              {variant.workingSubtitle && <span className="flex shrink-0"><Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin motion-reduce:animate-none" /></span>}
              <span className="truncate">{subtitle}</span>
            </span></p>}
          </div>
        </div>
        <div data-agent-chat-header-region="actions" data-testid="agent-header-cluster" className={header.clusterClass}>
          <button data-testid="profile-open-button" aria-label="Open Profile" className={`inline-flex shrink-0 items-center justify-center rounded-full ${header.profileClass}`}>
            <span data-testid="profile-photo" className={header.profilePhotoClass} />
          </button>
        </div>
      </div>
      {/* One's sheet holds the picker in the app. Only its row is mounted here. */}
      <div data-testid="one-sheet-model-row" className="absolute right-0 top-1/2 z-[1] w-full max-w-[430px] px-5">
        <ModelRuntimeCombobox
          surface={surface}
          preference={{
            user_id: "fixture",
            source: "user",
            choices: models.slice(0, variant.canPickOneModel ? 2 : 1).map(choice => ({
              ...choice, is_active: choice.model_id === model,
            })),
            selected_model: model,
            effective_model: model,
            effective_provider: "gemini",
          }}
          saving={false}
          puppyLive
          puppyState={variant.unlinked ? "unlinked" : variant.offline ? "quiet" : "live"}
          onSurfaceChange={next => {
            if (next === "puppy") setVisited(true);
            setSurface(next);
          }}
          onModelChange={setModel}
        />
      </div>
      {visited && (
        <section data-testid="puppy-surface" inert={!local} className={`absolute inset-x-0 bottom-0 ${plan.puppyHidden}`}>
          <div className={puppy.panelHeaderClass}>
            <div className={puppy.panelBodyClass}>
              <div className={puppy.controlsClass}>
                <button className={`${puppy.pickerClass} ${puppy.pickerInstanceClass}`} title={puppy.pickerTitle}>qwen3-30b-a3b-mlx</button>
                <button aria-pressed="true" className={puppy.pinOnClass}>{puppy.pinOnLabel}</button>
              </div>
            </div>
          </div>
          <textarea placeholder={puppy.composerPlaceholder} />
          <button aria-label={puppy.sendLabel}>↑</button>
        </section>
      )}
      <div data-one-transcript-viewport="true" inert={local} className={`${welcome.viewportClass} ${plan.oneTranscriptHidden}`}>
        <div role="region" data-testid="one-transcript" className={welcome.scrollClass}>
          <div className={welcome.transcriptColumnClass}>
            {variant.welcomeName !== undefined ? (
              <section data-testid="welcome" className={welcome.sectionClass}>
                <div className={welcome.columnClass}>
                  <h2 data-profile-role="identity-name" data-testid="welcome-heading" className={welcome.headingClass}>Hi {variant.welcomeName}</h2>
                  <p data-profile-role="header-description" className={welcome.descriptionClass}>What would you like to do today?</p>
                </div>
              </section>
            ) : <p>Here is what I found in your calendar.</p>}
          </div>
        </div>
      </div>
      <form data-testid="one-composer" className={`shrink-0 px-3 py-3 ${plan.oneComposerHidden}`}>
        <textarea data-testid={oneComposer.testId} aria-label={oneComposer.ariaLabel} />
      </form>
    </section>
  );
}

createRoot(root).render(<HeaderFixture />);
