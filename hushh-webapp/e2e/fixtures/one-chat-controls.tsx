import { createRoot } from "react-dom/client";
import { CHAT_MODEL_PICKER_CLASSNAME } from "@/components/agent/chat-message-styles";
import { SIDE_PANE_SHEET_SURFACE_CLASSNAME, sidePaneRetainedClassName } from "@/components/app-ui/side-pane-surface";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// Mount both open frames for measurement only. The picker receives a synthetic
// two-choice catalog. Service defaults and persistence belong to contract tests.
createRoot(document.getElementById("root")!).render(
  <>
    <div data-agent-history-drawer data-app-side-pane data-native-panel-group="history"
      data-side-pane-side="left" data-state="open" className={sidePaneRetainedClassName("left", true)} />
    <div data-slot="sheet-content" data-retained-side-pane="right" data-sheet-side="right" data-app-side-pane data-native-panel-group="profile"
      data-side-pane-side="right" data-state="open" data-testid="profile-pane"
      className={`${SIDE_PANE_SHEET_SURFACE_CLASSNAME} ${sidePaneRetainedClassName("right", true)}`} />
    <main data-app-inline-measure="bottom-chrome" data-app-chat-active
      className="relative z-(--z-transient) flex justify-end p-5">
      <Select preferMorphyPopover defaultValue="helium">
        <SelectTrigger aria-label="One's model" className={CHAT_MODEL_PICKER_CLASSNAME}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end" sideOffset={6} className="min-w-[12.5rem]">
          <SelectItem value="helium">Gemini Helium</SelectItem>
          <SelectItem value="hydrogen">Gemini 4 Hydrogen</SelectItem>
        </SelectContent>
      </Select>
    </main>
  </>,
);
