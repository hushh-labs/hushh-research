import { Fragment } from "react";
import { CHAT_COLUMN_CLASSNAME, CHAT_TRANSCRIPT_CLASSNAME, chatMessageWidth } from "@/components/agent/chat-message-styles";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

// The shared muted tone matches the light chat canvas, so it would not show.
const LINE = "bg-foreground/[0.08]";

/**
 * Covers the transcript from the tap on a chat until its messages arrive.
 * Same insets and column as the transcript, resting at the end where a chat
 * opens, so the messages replace it in place.
 */
export function ChatOpeningPlaceholder({ title }: { title: string }) {
  return (
    <div
      role="status"
      aria-label={`Opening ${title}`}
      data-testid="agent-chat-opening"
      className={cn(CHAT_TRANSCRIPT_CLASSNAME, "pointer-events-none absolute inset-0 !overflow-hidden")}
    >
      <div className={cn(CHAT_COLUMN_CLASSNAME, "justify-end pb-10")} aria-hidden="true">
        {["w-2/5", "w-3/5"].map((width) => (
          <Fragment key={width}>
            <Skeleton className={cn(chatMessageWidth(true), LINE, width, "h-11 self-end rounded-[20px]")} />
            {/* In by the padding of a reply card, so its text lands where these lines were. */}
            <div className={cn(chatMessageWidth(false), "flex flex-col gap-2.5 pb-4 pl-[clamp(1rem,2.4vw,1.25rem)]")}>
              <Skeleton className={cn(LINE, "h-4 w-11/12")} />
              <Skeleton className={cn(LINE, "h-4 w-4/5")} />
              <Skeleton className={cn(LINE, "h-4 w-1/2")} />
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  );
}
