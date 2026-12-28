import { type CSSProperties, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AmbientChromeController } from "../../components/app-ui/ambient-chrome-mask";
import { AppBottomShell } from "../../components/app-ui/app-bottom-shell";
import { AgentChatWorkspace } from "../../components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "../../components/agent/agent-dock";
import { AgentBarSurface, RetainedAgentBar } from "../../components/agent/agent-bar-surface";
import {
  BOTTOM_CHROME_COLUMN_CLASSNAME,
  BOTTOM_CHROME_INSET_CLASSNAME,
} from "../../components/app-ui/bottom-chrome-column";
import { OneVoiceControl } from "../../components/one-voice/one-voice-control";
import { VoiceSessionProvider } from "../../components/one-voice/voice-session-provider";
import { Toaster } from "../../components/ui/sonner";
import { publishValidatedAuthSessionPrincipal } from "../../lib/auth/session-owner";
import { OneModelConnection } from "../../components/agent/one-model-connection";
import { ApiService } from "../../lib/services/api-service";
import { useKaiBottomChromeProgressCssVar } from "../../lib/navigation/finance-bottom-chrome-visibility";

import { PreVaultUserStateService, type PreVaultUserState } from "../../lib/services/pre-vault-user-state-service";

const firstChat = new URLSearchParams(location.search).has("firstChat");
PreVaultUserStateService.getCachedBootstrapState = () => ({
  setupCompleted: true, setupCapabilityIds: [],
  oneChatOnboarding: firstChat
    ? { firstChat: true, version: 1, status: "in_progress", skipped: ["focus", "tone"], answered: [] }
    : null,
} as PreVaultUserState);

const typingProof = new URLSearchParams(location.search).has("typing");
if (typingProof) {
  // The typing fixture represents a synthetic owner with a loopback runtime.
  // Keep the app stream parser and history client behind its transport boundary.
  // eslint-disable-next-line no-restricted-syntax -- The fixture implements the browser transport stub.
  ApiService.agentChatRequest = (path, init) => fetch(path, init);
  // Keep status and wake checks on the same synthetic owner as the transport.
  if (location.search.includes("feedback=1")) {
    // A new synthetic owner has no saved domain snapshots.
    const apiFetch = ApiService.apiFetch.bind(ApiService);
    ApiService.apiFetch = (path, init) => String(path).includes("/domain-snapshot/")
      ? Promise.resolve(new Response(null, { status: 404 }))
      : apiFetch(path, init);
  }
  const wake = new URLSearchParams(location.search).has("wake");
  ApiService.getPersonalAgentStatus = async () => wake
    ? { state: "active", health: "healthy", deploymentTarget: "ace" } : {};
  if (wake) {
    ApiService.wakePod = () => new Promise(resolve => {
      window.addEventListener("fixture-waking", () => resolve({ state: "waking", etaMs: 12000 }), { once: true });
    });
  }
  if (new URLSearchParams(location.search).has("native")) {
    window.addEventListener("fixture-sign-out", () => publishValidatedAuthSessionPrincipal(null));
    ApiService.ownerPodRequest = (path, init, _wake, admitted) => {
      admitted?.("fixture-pod");
      // eslint-disable-next-line no-restricted-syntax -- Synthetic pod transport, confined to the loopback fixture.
      return fetch("/fixture-pod/" + path, init);
    };
  }
}

publishValidatedAuthSessionPrincipal(location.search.includes("anonymous=1") ? null : {
  firebaseUid: "new-chat-test-owner", ownerId: "new-chat-test-owner", accountGeneration: 0,
});
// The bar the other screens show, in the same retained shell as Chat.
const dashboardBar = location.search.includes("bar=1");
function ChatRoute() {
  const [open, setOpen] = useState(true);
  useEffect(() => {
    const toggle = () => setOpen(value => !value);
    window.addEventListener("fixture-route", toggle);
    return () => window.removeEventListener("fixture-route", toggle);
  }, []);
  return open ? <AgentChatWorkspace className={typingProof ? "h-dvh" : undefined} /> : null;
}
/** Chat under the bottom shell the app mounts, which owns the message bar and the navigation. */
function ShellChat() {
  useKaiBottomChromeProgressCssVar(true);
  return <AgentDockProvider>
    <AmbientChromeController enabled />
    <VoiceSessionProvider enabled><AppBottomShell model={SHELL_MODEL} /></VoiceSessionProvider>
    <div data-app-shell-root="true" data-app-chat-active="true" style={SHELL_MODEL.retainedChatHeightScoped ? RETAINED_CHAT_STYLE : undefined}><ChatRoute /></div>
    <Toaster />
  </AgentDockProvider>;
}
// The two heights the retained tab deck sets on Chat's own pane.
const RETAINED_CHAT_STYLE = {
  "--app-top-content-offset": "0px",
  "--app-bottom-shell-height": "calc(var(--app-bottom-fixed-ui, 0px) + var(--app-safe-area-bottom-effective, 0px))",
} as CSSProperties;
const SHELL_MODEL = {
  navigationHidden: false, agentBarHidden: true,
  // On phones and tablets Chat stays mounted between tabs, and the shell counts the bar's height.
  retainedChatHeightScoped: location.search.includes("retained=1"),
};
const root = createRoot(document.getElementById("root")!);
if (location.search.includes("shell=1")) root.render(<ShellChat />);
else if (location.search.includes("model_frame=1")) {
  root.render(<div style={{ width: "min(100%, 340px)" }}><OneModelConnection fullWidth connection={{
    user_id: "new-chat-test-owner", selected_model: null, source: "owner_pod", choices: [],
    effective_provider: "azure_openai", effective_model: "a-long-private-deployment-name", verification: "unverified",
  }} /></div>);
} else root.render(
  <AgentDockProvider>
    <AmbientChromeController enabled />
    <div className={`fixed inset-x-0 bottom-0 z-50 ${BOTTOM_CHROME_INSET_CLASSNAME} pb-[max(0.5rem,var(--app-safe-area-bottom-effective))]`}>
      <div className={`mx-auto flex ${BOTTOM_CHROME_COLUMN_CLASSNAME} flex-col items-center`}>
        <AgentDockVoiceBoundary>
          {location.search.includes("feedback=1")
            ? <RetainedAgentBar>{dashboardBar
              ? <VoiceSessionProvider enabled><OneVoiceControl /></VoiceSessionProvider>
              : <AgentBarSurface />}</RetainedAgentBar>
            : <AgentBarSurface />}
        </AgentDockVoiceBoundary>
      </div>
    </div>
    <ChatRoute />
    <Toaster />
  </AgentDockProvider>,
);
