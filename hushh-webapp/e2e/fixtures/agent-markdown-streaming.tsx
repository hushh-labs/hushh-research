import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";

import { AgentMarkdown } from "../../components/agent/agent-markdown";
import { OneChatBubble } from "../../components/agent/chat-message-styles";

/**
 * One answer inside the real chat bubble, fed by the spec through
 * `window.showAnswer`, so each partial answer is measured in a real browser.
 */
declare global {
  interface Window {
    showAnswer: (text: string, isStreaming: boolean) => void;
  }
}

function StreamingAnswer({ text, isStreaming }: { text: string; isStreaming: boolean }) {
  return (
    <main
      data-one-chat-surface
      className="min-h-dvh bg-[color:var(--one-chat-canvas)] px-4 py-6 text-foreground"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col" data-testid="answer">
        <OneChatBubble tone="assistant">
          <AgentMarkdown text={text} isStreaming={isStreaming} />
        </OneChatBubble>
      </div>
    </main>
  );
}

const root = createRoot(document.getElementById("root")!);
window.showAnswer = (text, isStreaming) =>
  flushSync(() => root.render(<StreamingAnswer text={text} isStreaming={isStreaming} />));
window.showAnswer("", true);
