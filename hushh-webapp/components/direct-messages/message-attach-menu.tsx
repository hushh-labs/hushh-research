"use client";

import { useRef, useState, type ReactNode, type RefObject } from "react";
import {
  CreditCard, FileCheck2, FileText, ImageIcon, Loader2, Lock, MapPin, Play, Plus, Wallet,
} from "@/components/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { useIsMobile } from "@/hooks/use-mobile";
import menuMotion from "@/components/agent/agent-attachment-composer.module.css";
import styles from "./direct-messages-page.module.css";

export type MessageAttachmentKind = "photo" | "video" | "document";
export type MessageRequestKind = "answer" | "question" | "card-request" | "location" | "wallet";

const LIMIT = "One file, up to 5 MB";
const ICON = "size-[22px] shrink-0";

const FILES = [
  { kind: "photo", title: "Photo", hint: "JPEG, PNG or WebP", iconColor: "#007aff", icon: <ImageIcon className={ICON} aria-hidden="true" /> },
  { kind: "video", title: "Video", hint: "MP4 or WebM", iconColor: "#007aff", icon: <Play className={ICON} aria-hidden="true" /> },
  { kind: "document", title: "Document", hint: "PDF, Word or text", iconColor: "#6E62E5", icon: <FileText className={ICON} aria-hidden="true" /> },
] as const satisfies readonly { kind: MessageAttachmentKind; title: string; hint: string; iconColor: string; icon: ReactNode }[];

const REQUESTS: readonly {
  kind: MessageRequestKind; title: string; hint: string; iconColor: string; icon: ReactNode; testId: string; voiceControlId?: string;
}[] = [
  { kind: "answer", title: "Request a document", hint: "Ask for a file or document", iconColor: "#0A84FF", testId: "dm-composer-ask-or-request-doc",
    icon: <FileCheck2 className={ICON} aria-hidden="true" /> },
  { kind: "question", title: "Ask a question", hint: "Send a private question", iconColor: "#30B0C7", testId: "dm-composer-ask-question",
    voiceControlId: "messages-ask-question", icon: <Lock className={ICON} aria-hidden="true" /> },
  { kind: "card-request", title: "Request a card", hint: "Ask for a Wallet card", iconColor: "#FF9500", testId: "dm-composer-request-card",
    voiceControlId: "messages-request-card", icon: <Wallet className={ICON} aria-hidden="true" /> },
  { kind: "location", title: "Share location", hint: "Live, for a time you choose", iconColor: "#34C759", testId: "dm-composer-share-location",
    icon: <MapPin className={ICON} aria-hidden="true" /> },
  { kind: "wallet", title: "Share Wallet card", hint: "From your Wallet", iconColor: "#007aff", testId: "dm-composer-share-wallet",
    icon: <CreditCard className={ICON} aria-hidden="true" /> },
];

/**
 * The plus menu of every conversation, with a person or in a circle. Phones get
 * a bottom sheet and wide screens a compact 216px vertical drop-up popover.
 */
export function MessageAttachMenu({ buttonRef, busy = false, disabled, onPick, onRequest }: {
  buttonRef?: RefObject<HTMLButtonElement | null>;
  busy?: boolean;
  disabled: boolean;
  /** Runs inside the tap, because a browser opens a file picker only there. */
  onPick: (kind: MessageAttachmentKind) => void;
  onRequest?: (kind: MessageRequestKind) => void;
}) {
  const isPhone = useIsMobile();
  const [open, setOpen] = useState(false);
  const chose = useRef(false);
  const choose = (run: () => void) => () => { chose.current = true; setOpen(false); run(); };
  /** What was chosen opens next and takes the focus. Closing without a choice gives it back to the button. */
  const keepFocus = (event: Event) => { if (chose.current) event.preventDefault(); chose.current = false; };

  const trigger = (
    <button ref={buttonRef} type="button" data-message-attach data-open={open ? "true" : undefined} className={styles.attachButton}
      aria-label="Add attachment" title="Add attachment" disabled={disabled || busy} aria-busy={busy}>
      {busy ? <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        : <Plus className="size-[22px] transition-transform duration-150" aria-hidden="true" />}
    </button>
  );
  const list = (
    <div className="flex flex-col" data-one-type-scale="16-14-12" data-messages-type-scale>
      {FILES.map((item) => <AttachRow key={item.kind} {...item} onClick={choose(() => onPick(item.kind))} />)}
      {onRequest ? REQUESTS.map((item) => <AttachRow key={item.kind} {...item} onClick={choose(() => onRequest(item.kind))} />) : null}
    </div>
  );

  if (isPhone) return (
    <Sheet open={open} onOpenChange={setOpen} modal>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent side="bottom" data-testid="message-attach-sheet" overlayClassName="[--app-scrim-filter:none]"
        onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={keepFocus}
        className="mx-auto gap-1 rounded-t-[20px] border-t border-[color:var(--chat-line,var(--app-separator))] bg-[color:var(--chat-surface,var(--background))] px-2 pb-[max(1.25rem,env(safe-area-inset-bottom,0px))] pt-2 shadow-[0_-18px_48px_-24px_rgba(15,23,42,0.28)] [contain:layout_style_paint] sm:max-w-lg">
        <SheetHeader className="px-3 pb-1 text-left">
          <SheetTitle className="text-base font-semibold">Add to message</SheetTitle>
          <SheetDescription className="text-xs text-muted-foreground">{LIMIT}</SheetDescription>
        </SheetHeader>
        <div>{list}</div>
      </SheetContent>
    </Sheet>
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent data-testid="message-attach-popover" aria-label="Add to message" side="top" align="start"
        sideOffset={10} swipeToDismiss={false} onCloseAutoFocus={keepFocus}
        className={`${menuMotion.menu} max-h-(--radix-popover-content-available-height) w-[216px] max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain rounded-[12px] border border-[color:var(--chat-line,var(--app-glass-border))] bg-[color:var(--chat-surface,var(--popover))] p-[8px] text-[color:var(--chat-text,var(--foreground))] shadow-[0_2px_12px_rgba(0,0,0,0.12)] dark:shadow-[0_4px_16px_rgba(0,0,0,0.45)] [contain:layout_style_paint]`}>
        {list}
      </PopoverContent>
    </Popover>
  );
}

function AttachRow({ title, hint, icon, iconColor, testId, voiceControlId, onClick }: {
  title: string; hint: string; icon: ReactNode; iconColor: string; testId?: string; voiceControlId?: string; onClick: () => void;
}) {
  return (
    <button type="button" data-testid={testId} data-voice-control-id={voiceControlId} aria-label={title} title={hint} onClick={onClick}
      className="relative flex h-[48px] w-full items-center gap-[14px] overflow-hidden rounded-[8px] px-[12px] text-left text-[15px] font-normal leading-[21px] text-[color:var(--chat-text,var(--foreground))] transition-colors duration-100 hover:bg-[color:var(--chat-surface-2)] active:bg-[color:var(--chat-surface-2)] active:duration-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--chat-accent,var(--app-accent))]/50">
      <span className="inline-flex shrink-0 items-center justify-center" style={{ color: iconColor }}>{icon}</span>
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <MaterialRipple variant="none" effect="fade" disableHover />
    </button>
  );
}
