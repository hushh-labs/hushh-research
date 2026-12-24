import { createRoot } from "react-dom/client";
import { nativeFeedbackToast as toast } from "../../lib/capacitor/native-feedback";
import { Toaster } from "../../components/ui/sonner";
import { createSlowNoticeToastPort } from "../../components/agent/agent-chat-slow-notice";
import {
  SlowTurnNotice,
  slowNoticeView,
  type SlowNoticeState,
} from "../../lib/agent/agent-chat-slow-notice";

/**
 * The slow-reply notice from the production port, inside the production
 * Toaster mounted exactly as `app/providers.tsx` mounts it, over a chat-shaped
 * page: a transcript and a composer fixed to the bottom above the home
 * indicator. The safe areas are an iPhone's (59 pt top, 34 pt bottom), set
 * through the same `--app-safe-area-*` tokens the native shell publishes.
 * The header and composer stand in for the fixed shell. The spec measures
 * their bounds using the same safe-area and header tokens as the app.
 */
declare global {
  interface Window {
    slowNotice: {
      showToast: (variant: "default" | "success" | "info" | "warning" | "error" | "action" | "bottom") => void;
      undoCount: number;
      show: (state: SlowNoticeState) => void;
      clear: () => void;
      /** Drive the real controller: begin a turn, raise, and report dismissals. */
      controller: SlowTurnNotice;
      dismissals: number;
    };
  }
}

const port = createSlowNoticeToastPort(() => {
  window.slowNotice.dismissals += 1;
  controller.dismissedByPerson();
});
const controller = new SlowTurnNotice(port);

window.slowNotice = {
  undoCount: 0,
  showToast(variant) {
    const options = { duration: Infinity };
    switch (variant) {
      case "bottom": toast("Changes saved", { ...options, position: "bottom-center" }); break;
      case "default": toast("Changes saved", options); break;
      case "success": toast.success("Changes saved", options); break;
      case "info": toast.info("Sync complete", options); break;
      case "warning": toast.warning("Check your connection", options); break;
      case "error": toast.error("Could not save changes", options); break;
      case "action":
        toast("Chat archived", {
          ...options,
          action: { label: "Undo", onClick: () => { window.slowNotice.undoCount += 1; } },
        });
        break;
    }
  },
  show: (state) => port.show(slowNoticeView(state)),
  clear: () => port.clear(),
  controller,
  dismissals: 0,
};

function Fixture() {
  return (
    <div data-one-chat-surface className="min-h-screen bg-[color:var(--one-chat-canvas)] text-foreground">
      <header
        data-app-top-bar
        className="fixed inset-x-0 top-0 flex items-end justify-center pb-4 font-semibold"
        style={{ height: "var(--top-shell-reserved-height)" }}
      >
        One
      </header>
      <div className="px-3 pt-[calc(var(--top-shell-reserved-height)+96px)] pb-40">
        <div className="mx-auto flex w-full max-w-[var(--app-bottom-shell-max-width)] flex-col gap-3">
          <div className="ml-auto max-w-[90%] rounded-[20px] bg-foreground/[0.06] px-4 py-2 text-sm leading-6">
            Plan my week around the launch
          </div>
        </div>
      </div>
      <form
        data-testid="fixture-composer-shell"
        className="fixed inset-x-0 bottom-0 px-3 pt-3 pb-[calc(var(--app-safe-area-bottom,0px)+12px)]"
        onSubmit={(event) => event.preventDefault()}
      >
        <div className="mx-auto w-full max-w-[var(--app-bottom-shell-max-width)]">
          <div data-testid="fixture-composer" className="h-14 rounded-[26px] bg-foreground/[0.045]" />
        </div>
      </form>
      <Toaster visibleToasts={2} closeButton />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
