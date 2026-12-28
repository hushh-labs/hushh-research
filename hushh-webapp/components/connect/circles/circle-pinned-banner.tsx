"use client";

import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { Pin, X } from "@/components/icons";
import { connectPersonName } from "@/lib/connections/person-label";
import type { OpenChatMessage } from "./circle-chat-message";

export function CirclePinnedBanner({
  message,
  viewerUserId,
  onJump,
  onUnpin,
}: {
  message: OpenChatMessage;
  viewerUserId: string;
  onJump: (message: OpenChatMessage) => void;
  onUnpin: (messageId: string) => void;
}) {
  const author =
    message.senderUserId === viewerUserId
      ? "You"
      : connectPersonName({ displayName: message.senderName });
  const preview =
    message.content?.text?.trim() ||
    message.content?.attachment?.name ||
    message.content?.image?.name ||
    "Attachment";

  return (
    <div
      role="region"
      aria-label="Pinned circle message"
      className="flex items-center gap-2 border-b border-border/60 bg-background/80 px-4 py-2 backdrop-blur-sm"
    >
      <button
        type="button"
        onClick={() => onJump(message)}
        className="relative isolate touch-manipulation active:enabled:duration-0 active:enabled:opacity-[0.86] motion-reduce:transition-none flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-[10px] px-0.5 py-0.5 text-left transition-colors hover:opacity-80"
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-black/[0.05] text-[color:var(--app-accent)] dark:bg-white/[0.08]">
          <Pin weight="fill" className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[11px] font-medium leading-tight text-muted-foreground">
            Pinned · {author}
          </span>
          <span className="block truncate text-[13px] text-foreground">
            {preview}
          </span>
        </span>
        <MaterialRipple variant="none" effect="glass" disableHover />
      </button>
      <button
        type="button"
        aria-label="Unpin message"
        onClick={() => onUnpin(message.id)}
        className="relative isolate touch-manipulation active:enabled:duration-0 active:enabled:opacity-[0.86] motion-reduce:transition-none flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground dark:hover:bg-white/[0.08]"
      >
        <X className="h-4 w-4" aria-hidden="true" />
        <MaterialRipple variant="none" effect="glass" disableHover />
      </button>
    </div>
  );
}
