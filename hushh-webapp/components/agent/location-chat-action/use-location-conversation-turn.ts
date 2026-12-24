import { useLayoutEffect, useRef, useState } from "react";
import type { LocationConversationReply, LocationWaitingReview } from "@/lib/agent/main-chat-location-conversation";

export type LocationConversationProps = {
  onConversationReply?: (handler: LocationConversationReply | null) => void;
  onConversationText?: (text: string) => void;
};

/** Register only the reply for the visible owner-scoped question. History has no handler. */
export function useLocationConversationTurn(
  { onConversationReply, onConversationText }: LocationConversationProps,
  text: string | null,
  respond: LocationConversationReply | null,
  waiting: LocationWaitingReview | null = null,
) {
  const active = useRef<{ text: string | null; respond: LocationConversationReply | null; waiting: LocationWaitingReview | null } | null>(null);
  const [replyNumber, setReplyNumber] = useState(0);
  useLayoutEffect(() => {
    active.current = { text, respond, waiting };
    return () => { active.current = null; };
  });
  const canReply = Boolean(respond && text);
  useLayoutEffect(() => {
    if (!onConversationReply || !canReply) return;
    const handle: LocationConversationReply = (message, displayedQuestion, read) => {
      const current = active.current;
      if (!current?.respond || (!read && displayedQuestion !== current.text)) return false;
      const answer = current.respond(message, displayedQuestion, read);
      // Nothing changed on the card: the chat says which button to tap.
      if (answer !== true) return answer;
      // A retry or an unchanged duration still opens a new answer in the transcript.
      setReplyNumber((previous) => previous + 1);
      return true;
    };
    // Read when asked, so it is always about what the card shows now.
    Object.defineProperty(handle, "waiting", { get: () => active.current?.waiting ?? null });
    onConversationReply(handle);
    return () => onConversationReply(null);
  }, [canReply, onConversationReply]);
  useLayoutEffect(() => {
    if (text) onConversationText?.(text);
  }, [onConversationText, replyNumber, text]);
}
