"use client";

import { useRef, useState, type ReactNode, type RefObject } from "react";
import {
  ChevronRight, CreditCard, FileText, ImageIcon, Loader2, MapPin, MessageCircle, Play, Plus, Share2, Wallet,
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
const ICON = "size-[18px]";

const FILES = [
  { kind: "photo", title: "Photo", hint: "JPEG, PNG or WebP", icon: <ImageIcon className={ICON} aria-hidden="true" /> },
  { kind: "video", title: "Video", hint: "MP4 or WebM", icon: <Play className={ICON} aria-hidden="true" /> },
  { kind: "document", title: "Document", hint: "PDF, Word or text", icon: <FileText className={ICON} aria-hidden="true" /> },
] as const satisfies readonly { kind: MessageAttachmentKind; title: string; hint: string; icon: ReactNode }[];

const REQUESTS: readonly {
  kind: MessageRequestKind; title: string; hint: string; icon: ReactNode; testId: string; voiceControlId?: string;
}[] = [
  { kind: "answer", title: "Request a document", hint: "Ask for a file or document", testId: "dm-composer-ask-or-request-doc",
    icon: <Share2 className={ICON} aria-hidden="true" /> },
  { kind: "question", title: "Ask a question", hint: "Send a private question", testId: "dm-composer-ask-question",
    voiceControlId: "messages-ask-question", icon: <MessageCircle className={ICON} aria-hidden="true" /> },
  { kind: "card-request", title: "Request a card", hint: "Ask for a Wallet card", testId: "dm-composer-request-card",
    voiceControlId: "messages-request-card", icon: <CreditCard className={ICON} aria-hidden="true" /> },
  { kind: "location", title: "Share location", hint: "Live, for a time you choose", testId: "dm-composer-share-location",
    icon: <MapPin className={ICON} aria-hidden="true" /> },
  { kind: "wallet", title: "Share Wallet card", hint: "From your Wallet", testId: "dm-composer-share-wallet",
    icon: <Wallet className={ICON} aria-hidden="true" /> },
];

/**
 * The plus menu of every conversation, with a person or in a circle. Phones get
 * a bottom sheet and wide screens a popover, as in Chat with One. The shared
 * choices come first, in one order. Pass `onRequest` only where the choices
 * for one person apply; they follow in the same list style.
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
    <button ref={buttonRef} type="button" data-message-attach className={styles.attachButton}
      aria-label="Add attachment" title="Add attachment" disabled={disabled || busy} aria-busy={busy}>
      {busy ? <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        : <Plus className="size-5" aria-hidden="true" />}
    </button>
  );
  const list = (
    <div className="grid gap-2.5" data-one-type-scale="16-14-12" data-messages-type-scale>
      <AttachCard label="Files">
        {FILES.map((item) => <AttachRow key={item.kind} {...item} onClick={choose(() => onPick(item.kind))} />)}
      </AttachCard>
      {onRequest ? (
        <AttachCard label="Requests and sharing">
          {REQUESTS.map((item) => <AttachRow key={item.kind} {...item} opens onClick={choose(() => onRequest(item.kind))} />)}
        </AttachCard>
      ) : null}
    </div>
  );

  if (isPhone) return (
    <Sheet open={open} onOpenChange={setOpen} modal>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent side="bottom" data-testid="message-attach-sheet" overlayClassName="[--app-scrim-filter:none]"
        onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={keepFocus}
        className="mx-auto gap-2 rounded-t-[26px] border-t border-[color:var(--app-separator)] bg-[color:var(--app-surface-elevated,var(--background))] px-4 pb-[max(1.5rem,env(safe-area-inset-bottom,0px))] pt-1 shadow-[0_-18px_48px_-24px_rgba(15,23,42,0.28)] [contain:layout_style_paint] sm:max-w-lg">
        <SheetHeader className="pb-1.5 text-left">
          <SheetTitle className="text-base font-semibold">Add to message</SheetTitle>
          <SheetDescription className="text-xs text-muted-foreground">{LIMIT}</SheetDescription>
        </SheetHeader>
        <div className="mt-1">{list}</div>
      </SheetContent>
    </Sheet>
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent data-testid="message-attach-popover" aria-label="Add to message" side="top" align="start"
        sideOffset={10} swipeToDismiss={false} onCloseAutoFocus={keepFocus}
        className={`${menuMotion.menu} max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain rounded-[24px] border border-[color:var(--app-glass-border)] bg-popover p-2 shadow-[0_24px_56px_-28px_rgba(15,23,42,0.34)] [contain:layout_style_paint]`}>
        {list}
        <p className="m-0 px-3 pb-1 pt-2 text-xs text-muted-foreground">{LIMIT}</p>
      </PopoverContent>
    </Popover>
  );
}

function AttachCard({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} data-ui-role="grouped-card"
      className="divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-[16px] border border-[color:var(--app-glass-border)] bg-background/60 dark:bg-white/[0.04]">
      {children}
    </div>
  );
}

function AttachRow({ title, hint, icon, testId, voiceControlId, opens = false, onClick }: {
  title: string; hint: string; icon: ReactNode; testId?: string; voiceControlId?: string; opens?: boolean; onClick: () => void;
}) {
  return (
    <button type="button" data-testid={testId} data-voice-control-id={voiceControlId} aria-label={title} title={hint} onClick={onClick}
      className="relative flex w-full items-center gap-3 overflow-hidden rounded-[12px] px-3 py-2.5 text-left transition-colors hover:bg-foreground/[0.045] active:bg-foreground/[0.075] active:duration-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent)]/50">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-foreground/[0.055] text-foreground dark:bg-white/[0.08]">{icon}</span>
      <span className="min-w-0 flex-1 break-words">
        <span className="block text-[14.5px] font-medium leading-5 text-foreground">{title}</span>
        <span className="block text-[12px] leading-4 text-muted-foreground">{hint}</span>
      </span>
      {opens ? <ChevronRight className="size-4 shrink-0 text-muted-foreground/70" aria-hidden="true" /> : null}
      <MaterialRipple variant="none" effect="fade" disableHover />
    </button>
  );
}
