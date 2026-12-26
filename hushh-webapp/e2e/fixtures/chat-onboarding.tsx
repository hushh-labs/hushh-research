import { useState } from "react";
import { OneNameDialog } from "../../components/agent/one-name-dialog";
import { OneAccessOverview } from "../../components/agent/one-access-overview";
import { createRoot } from "react-dom/client";

import { CHAT_USER_BUBBLE_CLASSNAME } from "../../components/agent/chat-message-styles";
import { AgentFollowUpSuggestions, AgentSuggestionList } from "../../components/agent/agent-follow-up-suggestions";
import { ChatOnboardingDailyTip, FirstChatGreeting } from "../../components/agent/chat-onboarding/chat-onboarding-transcript";
import { useChatOnboarding } from "../../lib/agent/chat-onboarding/use-chat-onboarding";
import { useOneDisplayName } from "../../lib/agent/use-one-display-name";
import { beginChatPreferredNameTurn } from "../../lib/agent/chat-preferred-name-turn";
import { saveChatPreferredName } from "../../lib/agent/owner-style-settings-writer";
import { ApiService } from "@/lib/services/api-service";

function Harness() {
  const [tipOpen, setTipOpen] = useState(true);
  return (
    <main data-agent-chat-workspace="page" data-profile-type-scale="chat" className="min-h-dvh bg-background px-4 pt-5 text-foreground sm:px-6 lg:px-8">
      <div data-testid="transcript" className="mx-auto flex w-full max-w-4xl flex-col gap-6">
        <div className="flex flex-col gap-2">
          <AgentSuggestionList
            suggestions={["What's on my calendar this week?", "Which emails need a reply?", "Who has access to my information?"]}
            layout="starter-grid"
            label="Start a conversation"
            testId="agent-prompt-suggestions"
            onSelect={() => undefined}
          />
          {tipOpen ? (
            <ChatOnboardingDailyTip
              tip="Which emails need a reply?"
              onUse={() => undefined}
              onDismiss={() => setTipOpen(false)}
            />
          ) : null}
        </div>
        <div data-message-role="assistant" className="flex w-full justify-start">What can I help with?</div>
        <div data-message-role="user" className="flex w-full justify-end">
          <div className={`text-sm leading-6 ${CHAT_USER_BUBBLE_CLASSNAME}`}>
            <span className="whitespace-pre-wrap break-words">Prepare a short plan for tomorrow.</span>
          </div>
        </div>
        <AgentFollowUpSuggestions
          suggestions={["Show my connected apps", "Help me prepare for tomorrow with a short plan that I can review and edit before using it"]}
          onSelect={() => undefined}
        />
      </div>
    </main>
  );
}

function NameJourney() {
  const ordinary = window.location.search.includes("ordinary-name");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState("");
  const name = useOneDisplayName();
  const controller = useChatOnboarding({
    userId: "synthetic-owner", displayName: name, vaultKey: "ab".repeat(32),
    vaultOwnerToken: "synthetic-owner-token", isVaultUnlocked: true,
  });
  async function submit() {
    if (!text.trim() || sending || controller.busy) return;
    const nameTurn = beginChatPreferredNameTurn({
      isCurrent: () => true,
      save: (chosen, beforeEffect, mayPublish) => saveChatPreferredName({
        userId: "synthetic-owner", vaultKey: "ab".repeat(32),
        vaultOwnerToken: "synthetic-owner-token", name: chosen, beforeEffect, mayPublish,
      }),
    });
    controller.acceptTask();
    setSending(true);
    setMessage("");
    try {
      const response = await ApiService.apiFetch("/__fixture/one", { method: "POST", body: JSON.stringify({ text }) });
      if (!response.ok) throw new Error("Synthetic turn failure");
      const result = await response.json();
      nameTurn?.stage(result, "name-call");
      const saved = await nameTurn?.finish(true);
      if (saved === true) setMessage("Preferred name saved.");
      else if (saved === false) setMessage("Couldn't save your name. Please try again.");
      setText("");
    } catch {
      void nameTurn?.finish(false);
      setMessage("I couldn't read that reply. Please try again.");
    } finally { setSending(false); }
  }
  return <main className="mx-auto flex h-dvh bg-background max-w-4xl flex-col gap-6 overflow-y-auto p-4 text-foreground">
    <div aria-label="Chat profile name" className="text-center">{name}</div>
    <OneNameDialog userId="synthetic-owner" vaultKey={"ab".repeat(32)}
      vaultOwnerToken="synthetic-owner-token" name={name} />
    {!ordinary && controller.pending && <FirstChatGreeting controller={controller} />}
    <form onSubmit={event => { event.preventDefault(); void submit(); }} className="mt-auto flex gap-2">
      <input aria-label="Your reply" placeholder="Message One"
        value={text} onChange={event => setText(event.target.value)} disabled={sending || controller.busy}
        className="min-h-11 min-w-0 flex-1 rounded-full border px-4" />
      <button disabled={sending || controller.busy || !text.trim()} className="min-h-11 px-4">Send</button>
    </form>
    <p role="status">{sending || controller.busy ? "Saving your answer…" : message}</p>
  </main>;
}

function AccessJourney() {
  return <main className="mx-auto h-dvh max-w-md overflow-y-auto p-4 text-foreground">
    <h2 className="mb-4 text-lg font-semibold">One access</h2>
    <OneAccessOverview onNavigate={() => undefined}>
      <p>No apps connected.</p>
    </OneAccessOverview>
  </main>;
}

createRoot(document.getElementById("root")!).render(
  window.location.search.includes("access") ? <AccessJourney />
    : /name-journey|ordinary-name/.test(window.location.search) ? <NameJourney /> : <Harness />,
);
