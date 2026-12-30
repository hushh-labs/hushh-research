import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ModelRuntimeCombobox } from "@/components/agent/model-runtime-combobox";
import { SIDE_PANE_SHEET_SURFACE_CLASSNAME, sidePaneRetainedClassName } from "@/components/app-ui/side-pane-surface";
import type { ModelPreference } from "@/lib/services/model-preference-service";

// Mount both open frames for measurement only. The picker receives a synthetic
// two-choice catalog. Service defaults and persistence belong to contract tests.
function RuntimePicker() {
  const [surface, setSurface] = useState<"one" | "puppy">("one");
  const [model, setModel] = useState("gemini-helium");
  const preference: ModelPreference = {
    user_id: "fixture-owner",
    selected_model: model,
    effective_model: model,
    effective_provider: "gemini",
    source: "user",
    choices: [
      { model_id: "gemini-helium", label: "Gemini Helium", is_default: true, is_active: model === "gemini-helium" },
      { model_id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", is_default: false, is_active: model === "gemini-4-hydrogen" },
    ],
  };
  return (
    <ModelRuntimeCombobox
      surface={surface}
      preference={preference}
      saving={false}
      puppyLive
      puppyState="unlinked"
      onSurfaceChange={setSurface}
      onModelChange={setModel}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <div data-agent-history-drawer data-app-side-pane data-native-panel-group="history"
      data-side-pane-side="left" data-state="open" className={sidePaneRetainedClassName("left", true)} />
    <div data-slot="sheet-content" data-retained-side-pane="right" data-sheet-side="right" data-app-side-pane data-native-panel-group="profile"
      data-side-pane-side="right" data-state="open" data-testid="profile-pane"
      className={`${SIDE_PANE_SHEET_SURFACE_CLASSNAME} ${sidePaneRetainedClassName("right", true)}`} />
    <main data-app-inline-container data-app-inline-measure="bottom-chrome" data-app-chat-active
      className="relative z-(--z-transient) flex justify-end p-5">
      {/* The width the picker has in One's sheet. */}
      <div className="w-full max-w-[390px]"><RuntimePicker /></div>
    </main>
  </>,
);
