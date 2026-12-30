"use client";

import { Pin, X } from "@/components/icons";
import type { DirectMessage } from "@/lib/services/direct-messages-service";
import { directMessagePlainText } from "./direct-message-shared-content";

type Props = {
  message: DirectMessage;
  peerLabel: string;
  onJump: (messageId: string) => void;
  onUnpin: (messageId: string) => void;
};

export function DirectMessagePinnedBanner({
  message,
  peerLabel,
  onJump,
  onUnpin,
}: Props) {
  const plain = directMessagePlainText(message.content)?.trim();
  const preview = plain || message.attachment?.name || "Shared card";
  const author = message.senderIsViewer ? "You" : peerLabel;

  return (
    <div
      role="region"
      aria-label="Pinned message"
      className="flex items-center gap-2 border-b border-border/60 bg-background/80 px-4 py-2 backdrop-blur-sm"
    >
      <button
        type="button"
        onClick={() => onJump(message.id)}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-[10px] py-0.5 text-left transition-colors hover:opacity-80"
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-black/[0.05] text-[color:var(--app-accent)] dark:bg-white/[0.08]">
          <Pin weight="fill" className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className="max-h-[var(--messages-editor-max-size)] min-w-0 flex-1 overflow-y-auto break-words">
          <span className="block text-[length:var(--one-type-caption-size,12px)] font-medium leading-tight text-muted-foreground">
            Pinned · {author}
          </span>
          <span className="block text-[length:var(--one-type-body-size,14px)] text-foreground">
            {preview}
          </span>
        </span>
      </button>
      <button
        type="button"
        aria-label="Unpin message"
        onClick={() => onUnpin(message.id)}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground dark:hover:bg-white/[0.08]"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
