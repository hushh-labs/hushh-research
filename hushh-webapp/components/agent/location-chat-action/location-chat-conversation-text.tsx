import { ONE_CHAT_MUSE_BUBBLE_CLASSNAME, OneChatBubble } from "@/components/agent/chat-message-styles";
import type { AgentMessage } from "@/components/agent/workspace/agent-message-transforms";
import { cn } from "@/lib/utils";

export function LocationChatConversationText({ message, text }: {
  message: Pick<AgentMessage, "id" | "status" | "sentAtMs" | "restoredFromHistory">;
  text: string;
}) {
  if (!text) return null;
  return (
    <div
      data-message-role="assistant"
      data-message-id={message.id}
      data-message-status={message.status}
      // Only off-screen restored history rows opt into content-visibility:auto;
      // toggling it on a live row right at stream completion inflates the row to
      // contain-intrinsic-size:88px (+34.5px) and drops the first click on pills below.
      data-agent-settled-row={message.restoredFromHistory ? "true" : undefined}
      data-message-sent-at={message.sentAtMs ? new Date(message.sentAtMs).toISOString() : undefined}
      className="motion-step-enter flex w-full items-start justify-start"
    >
      <OneChatBubble
        tone="assistant"
        className={cn(
          "one-muse-bubble w-fit min-w-0 max-w-[90%] sm:max-w-[min(82%,48rem)]",
          ONE_CHAT_MUSE_BUBBLE_CLASSNAME,
        )}
      >
        <p className="whitespace-pre-line">{text}</p>
      </OneChatBubble>
    </div>
  );
}
