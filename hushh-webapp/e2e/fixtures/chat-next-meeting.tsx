/** The next meeting card exactly as the server sends it, in the real chat bubble. */
import { createRoot } from "react-dom/client";

import { A2uiSurfaceView } from "../../components/a2ui/a2ui-surface-view";
import { OneChatBubble } from "../../components/agent/chat-message-styles";
import { dispatchA2uiSurfaceIntent } from "../../lib/a2ui/intent-registry";
import { applyA2uiMessage } from "../../lib/a2ui/surface-store";
import card from "./next-meeting-card.json";

const act = (surfaceId: string, intent: string) => {
  void dispatchA2uiSurfaceIntent({ surfaceId, intent, surface });
  // A phone blocks a link that opens after the tap has ended.
  document.body.dataset.inTap = String(Boolean(document.body.dataset.opened));
};
const surface = applyA2uiMessage(new Map(), card as never).get("next_meeting")!;

window.open = (url) => { document.body.dataset.opened = String(url); return null; };
createRoot(document.getElementById("root")!).render(
  <main data-one-chat-surface="" className="mx-auto w-full max-w-3xl p-4">
    <OneChatBubble role="assistant"><A2uiSurfaceView surface={surface} onSurfaceAction={act} /></OneChatBubble>
  </main>,
);
