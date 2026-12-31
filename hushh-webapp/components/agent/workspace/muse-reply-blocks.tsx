"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowBendUpLeft,
  Copy,
  FileText,
  Flag,
  MoreHorizontal,
  RotateCcw,
  Share2,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  X,
} from "@/components/icons";
import { useExitPresence } from "@hushh/morphy/ui/hooks/use-exit-presence";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { copyTextToClipboard } from "@/components/agent/chat-markdown-link";
import { ONE_CHAT_MUSE_BUBBLE_CLASSNAME } from "@/components/agent/chat-message-styles";
import {
  DELETE_EXCHANGE_HINT,
  DELETE_EXCHANGE_LABEL,
  DELETE_EXCHANGE_TOOLTIP,
  type OneChatReplyMessageDetail,
} from "@/components/agent/workspace/message-action-bar";
import {
  splitAssistantReplyBlocks,
  type MuseReplyBlock,
} from "@/lib/agent/muse-reply-blocks";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { cn } from "@/lib/utils";

type MuseBlockActionMenuProps = {
  id: string;
  label: string;
  text: string;
  role: "user" | "assistant";
  messageId: string;
  conversationId?: string | null;
  menuAlign?: "left" | "right";
  rating?: "up" | "down" | null;
  onRate?: (rating: "up" | "down" | null) => void;
  onRetry?: () => void;
  retryDisabled?: boolean;
  onReplyMessage?: (detail: OneChatReplyMessageDetail) => void;
  onDeleteMessage?: (messageId: string) => void;
};

export function MuseBlockActionMenu({
  id,
  label,
  text,
  role,
  messageId,
  conversationId,
  menuAlign = "right",
  rating = null,
  onRate,
  onRetry,
  retryDisabled = false,
  onReplyMessage,
  onDeleteMessage,
}: MuseBlockActionMenuProps) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const liked = rating === "up";
  const disliked = rating === "down";

  useLayoutEffect(() => {
    if (!open || typeof window === "undefined") {
      setMenuStyle(null);
      return;
    }
    const trigger = triggerRef.current;
    if (!trigger) return;

    const updatePosition = () => {
      const rect = trigger.getBoundingClientRect();
      const menuEl = menuRef.current;
      const menuWidth = menuEl?.offsetWidth || 224;
      const menuHeight = menuEl?.offsetHeight || 260;
      const viewportMargin = 12;
      const bottomSafeInset = 148;
      const topSafeInset = 72;
      const gap = 6;

      const spaceBelow = window.innerHeight - rect.bottom - bottomSafeInset;
      const spaceAbove = rect.top - topSafeInset;
      const openUpward = spaceBelow < menuHeight + gap && spaceAbove > spaceBelow;

      const preferredLeft =
        menuAlign === "left" ? rect.left : rect.right - menuWidth;
      const clampedLeft = Math.max(
        viewportMargin,
        Math.min(preferredLeft, window.innerWidth - menuWidth - viewportMargin),
      );

      if (openUpward) {
        setMenuStyle({
          position: "fixed",
          left: clampedLeft,
          bottom: Math.max(viewportMargin, window.innerHeight - rect.top + gap),
          zIndex: 1100,
        });
      } else {
        setMenuStyle({
          position: "fixed",
          left: clampedLeft,
          top: Math.min(rect.bottom + gap, window.innerHeight - menuHeight - viewportMargin),
          zIndex: 1100,
        });
      }
    };

    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    return () => window.cancelAnimationFrame(raf);
  }, [open, menuAlign]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        !actionsRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onViewportChange = () => setOpen(false);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [open]);

  const handleCopy = async () => {
    setOpen(false);
    try {
      await copyTextToClipboard(text);
      morphyToast.success("Copied.");
    } catch {
      morphyToast.error(role === "user" ? "Could not copy message." : "Could not copy response.");
    }
  };

  const handleReply = () => {
    setOpen(false);
    onReplyMessage?.({
      messageId,
      role,
      text,
      conversationId: conversationId ?? null,
    });
  };

  const handleDelete = () => {
    setOpen(false);
    onDeleteMessage?.(messageId);
  };

  return (
    <div
      ref={actionsRef}
      data-one-muse-block-actions={id}
      className={cn(
        "one-muse-block-actions relative flex-none",
        role === "user" && "flex-row-reverse",
      )}
    >
      {onReplyMessage ? (
        <button
          type="button"
          aria-label={`Reply to ${label}`}
          title="Reply"
          onClick={handleReply}
          className="relative grid h-9 w-9 touch-manipulation place-items-center overflow-hidden rounded-full text-muted-foreground transition-[color,background-color,opacity] duration-150 motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2"
        >
          <ArrowBendUpLeft size={18} aria-hidden="true" />
          <MaterialRipple variant="none" effect="glass" />
        </button>
      ) : null}
      <button
        ref={triggerRef}
        type="button"
        aria-label={`More actions for ${label}`}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "relative grid h-9 w-9 touch-manipulation place-items-center overflow-hidden rounded-full text-muted-foreground transition-[color,background-color,opacity] duration-150 motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] focus-visible:ring-offset-2",
          open
            ? "bg-foreground/[0.07] text-foreground"
            : "hover:bg-foreground/[0.07] hover:text-foreground",
        )}
      >
        <MoreHorizontal className="h-5 w-5" aria-hidden="true" />
        <MaterialRipple variant="none" effect="glass" />
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              role="group"
              aria-label={`Actions for ${label}`}
              style={menuStyle ?? { position: "fixed", visibility: "hidden", zIndex: 1100 }}
              className="min-w-[14rem] max-w-[16.5rem] rounded-[0.875rem] border border-border bg-background p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.14)] dark:shadow-[0_12px_32px_rgba(0,0,0,0.45)]"
            >
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="relative flex min-h-11 w-full touch-manipulation items-center gap-2.5 overflow-hidden rounded-[0.5rem] px-3 py-2 text-left text-sm text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]"
              >
                <Copy size={17} aria-hidden="true" />
                <span>Copy</span>
                <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
              </button>
              {onRate ? (
                <>
                  <button
                    type="button"
                    aria-pressed={liked}
                    onClick={() => {
                      setOpen(false);
                      onRate(liked ? null : "up");
                    }}
                    className={cn(
                      "relative flex min-h-11 w-full touch-manipulation items-center gap-2.5 overflow-hidden rounded-[0.5rem] px-3 py-2 text-left text-sm transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]",
                      liked ? "font-medium text-[color:var(--app-accent)]" : "text-foreground",
                    )}
                  >
                    <ThumbsUp size={17} weight={liked ? "fill" : "regular"} aria-hidden="true" />
                    <span>Like</span>
                    <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                  </button>
                  <button
                    type="button"
                    aria-pressed={disliked}
                    onClick={() => {
                      setOpen(false);
                      onRate(disliked ? null : "down");
                    }}
                    className={cn(
                      "relative flex min-h-11 w-full touch-manipulation items-center gap-2.5 overflow-hidden rounded-[0.5rem] px-3 py-2 text-left text-sm transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]",
                      disliked ? "font-medium text-[color:var(--app-accent)]" : "text-foreground",
                    )}
                  >
                    <ThumbsDown size={17} weight={disliked ? "fill" : "regular"} aria-hidden="true" />
                    <span>Dislike</span>
                    <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                  </button>
                </>
              ) : null}
              {onRetry ? (
                <button
                  type="button"
                  disabled={retryDisabled}
                  onClick={() => {
                    setOpen(false);
                    onRetry();
                  }}
                  className="relative flex min-h-11 w-full touch-manipulation items-center gap-2.5 overflow-hidden rounded-[0.5rem] px-3 py-2 text-left text-sm text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] disabled:pointer-events-none disabled:opacity-45"
                >
                  <RotateCcw className="h-[17px] w-[17px]" aria-hidden="true" />
                  <span>Regenerate</span>
                  <MaterialRipple variant="none" effect="fade" disableHover disabled={retryDisabled} className="z-0" />
                </button>
              ) : null}
              {onDeleteMessage ? (
                <div className="mt-1 border-t border-border/70 pt-1">
                  <button
                    type="button"
                    aria-label={DELETE_EXCHANGE_LABEL}
                    title={DELETE_EXCHANGE_TOOLTIP}
                    onClick={handleDelete}
                    className="relative flex min-h-11 w-full touch-manipulation items-start gap-2.5 overflow-hidden rounded-[0.5rem] px-3 py-2 text-left text-sm text-destructive transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/60"
                  >
                    <Trash2 className="mt-0.5 h-[17px] w-[17px] shrink-0" aria-hidden="true" />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span>{DELETE_EXCHANGE_LABEL}</span>
                      <span className="text-[11.5px] font-normal leading-4 text-muted-foreground">
                        {DELETE_EXCHANGE_HINT}
                      </span>
                    </span>
                    <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                  </button>
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

type MuseBlockRowProps = {
  block: MuseReplyBlock;
  messageId: string;
  conversationId?: string | null;
  showMenu: boolean;
  rating?: "up" | "down" | null;
  onRate?: (rating: "up" | "down" | null) => void;
  onRetry?: () => void;
  retryDisabled?: boolean;
  onChatAction?: (prompt: string) => void;
  onReplyMessage?: (detail: OneChatReplyMessageDetail) => void;
  onDeleteMessage?: (messageId: string) => void;
  onTouchHold?: (text: string, trigger: HTMLElement) => void;
  /** The last block of a reply that is still being written. */
  writing?: boolean;
  showCursor?: boolean;
  footer?: ReactNode;
};

function MuseBlockRow({
  block,
  messageId,
  conversationId,
  showMenu,
  rating,
  onRate,
  onRetry,
  retryDisabled,
  onChatAction,
  onReplyMessage,
  onDeleteMessage,
  onTouchHold,
  writing = false,
  showCursor = false,
  footer,
}: MuseBlockRowProps) {
  const holdProps = useTouchLongPress(onTouchHold ? trigger => onTouchHold(block.plainText, trigger) : undefined);

  return (
    <div
      data-one-muse-block={block.id}
      className={cn(
        "one-muse-message-row flex items-center gap-1 min-w-0 max-w-full",
        block.wide ? "w-full" : "w-fit",
      )}
    >
      <div
        data-one-muse-streaming={writing ? "true" : undefined}
        data-agent-streaming-settle={writing ? "true" : undefined}
        data-agent-streaming-cursor={writing && showCursor ? "true" : undefined}
        className={cn(
          "flex-1 min-w-0 max-w-full",
          block.wide
            ? "w-full py-0.5 text-one-body text-foreground"
            : cn("one-muse-bubble w-fit", ONE_CHAT_MUSE_BUBBLE_CLASSNAME),
        )}
        {...holdProps}
      >
        <AgentMarkdown
          text={block.markdown}
          isStreaming={writing}
          onChatAction={onChatAction}
        />
        {footer}
      </div>
      {showMenu ? (
        <MuseBlockActionMenu
          id={block.id}
          label={block.label}
          text={block.plainText}
          role="assistant"
          messageId={messageId}
          conversationId={conversationId}
          menuAlign="right"
          rating={rating}
          onRate={onRate}
          onRetry={onRetry}
          retryDisabled={retryDisabled}
          onReplyMessage={onReplyMessage}
          onDeleteMessage={onDeleteMessage}
        />
      ) : (
        // Hold the space of the two controls so the text does not rewrap when they arrive.
        <span aria-hidden="true" className="one-muse-block-actions h-9 w-[4.625rem] flex-none" />
      )}
    </div>
  );
}

export function MuseReplyBlocks({
  text,
  messageId,
  conversationId,
  isStreaming,
  showCursor,
  showBlockMenus,
  rating,
  onRate,
  onRetry,
  retryDisabled,
  onChatAction,
  onReplyMessage,
  onDeleteMessage,
  onTouchHold,
  footer,
}: {
  text: string;
  messageId: string;
  conversationId?: string | null;
  isStreaming: boolean;
  showCursor: boolean;
  showBlockMenus: boolean;
  rating?: "up" | "down" | null;
  onRate?: (rating: "up" | "down" | null) => void;
  onRetry?: () => void;
  retryDisabled?: boolean;
  onChatAction?: (prompt: string) => void;
  onReplyMessage?: (detail: OneChatReplyMessageDetail) => void;
  onDeleteMessage?: (messageId: string) => void;
  onTouchHold?: (text: string, trigger: HTMLElement) => void;
  footer?: ReactNode;
}) {
  const blocks = splitAssistantReplyBlocks(text);
  if (blocks.length === 0) {
    return footer ? (
      <div className={cn("one-muse-bubble w-fit max-w-full min-w-0", ONE_CHAT_MUSE_BUBBLE_CLASSNAME)}>
        {footer}
      </div>
    ) : null;
  }

  // The reply is written in the same blocks it settles into, so nothing moves at the end.
  return (
    <div data-one-muse-reply="true" className="grid w-full min-w-0 gap-1.5">
      {blocks.map((block, index) => (
        <MuseBlockRow
          key={block.id}
          block={block}
          messageId={messageId}
          conversationId={conversationId}
          showMenu={showBlockMenus}
          rating={rating}
          onRate={onRate}
          onRetry={onRetry}
          retryDisabled={retryDisabled}
          onChatAction={onChatAction}
          onReplyMessage={onReplyMessage}
          onDeleteMessage={onDeleteMessage}
          onTouchHold={onTouchHold}
          writing={isStreaming && index === blocks.length - 1}
          showCursor={showCursor}
          footer={index === blocks.length - 1 ? footer : undefined}
        />
      ))}
    </div>
  );
}

export function useTouchLongPress(onHold?: (trigger: HTMLElement) => void) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const originRef = useRef({ x: 0, y: 0 });
  const openedRef = useRef(false);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!onHold) return {};

  const cancel = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const isMobileHoldViewport = () =>
    typeof window !== "undefined" &&
    window.matchMedia("(hover: none), (pointer: coarse), (max-width: 639px)").matches;

  return {
    tabIndex: -1,
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse" && !isMobileHoldViewport()) return;
      cancel();
      openedRef.current = false;
      originRef.current = { x: event.clientX, y: event.clientY };
      const trigger = event.currentTarget;
      timerRef.current = setTimeout(() => {
        openedRef.current = true;
        onHold(trigger);
      }, 500);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      if (!timerRef.current) return;
      if (Math.hypot(event.clientX - originRef.current.x, event.clientY - originRef.current.y) > 10) {
        cancel();
      }
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
      if (!isMobileHoldViewport()) {
        // The browser's own menu still serves links, pictures, fields and selected
        // text, and Shift always reaches it.
        if (event.shiftKey || window.getSelection()?.toString() ||
            (event.target as Element).closest("a, button, img, video, audio, input, textarea, [contenteditable=true]")) return;
      }
      event.preventDefault();
      cancel();
      onHold(event.currentTarget);
    },
    onClickCapture: (event: ReactMouseEvent<HTMLElement>) => {
      if (openedRef.current) {
        event.preventDefault();
        event.stopPropagation();
        openedRef.current = false;
      }
    },
  };
}

export type LongPressTarget = {
  trigger: HTMLElement;
  text: string;
  role: "user" | "assistant";
};

export function MessageLongPressSheet({
  target: request,
  fullText,
  onReport,
  reported = false,
  onExitComplete,
  onReply,
  rating = null,
  onRate,
  onRetry,
  retryDisabled = false,
  onDelete,
}: {
  target: LongPressTarget;
  /** The whole message, when the pressed part is only one block of it. */
  fullText?: string;
  onReport?: () => void;
  reported?: boolean;
  onExitComplete: () => void;
  onReply?: (text: string) => void;
  rating?: "up" | "down" | null;
  onRate?: (rating: "up" | "down" | null) => void;
  onRetry?: () => void;
  retryDisabled?: boolean;
  onDelete?: () => void;
}) {
  const [dismissed, setDismissed] = useState<LongPressTarget | null>(null);
  const [selection, setSelection] = useState<LongPressTarget | null>(null);
  const [selectionError, setSelectionError] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const liked = rating === "up";
  const disliked = rating === "down";
  const onClose = () => setDismissed(request);
  useBackLayer(window.location.pathname, dismissed === request ? 0 : 100, () => { onClose(); return true; });
  const { target, closing, rootRef, panelRef } = useExitPresence(
    dismissed === request ? null : request,
    {
      scope: request.role,
      preset: "dialog",
      onExitComplete: () => {
        // A tap through the fading layer may already have moved focus elsewhere.
        if (request.trigger.isConnected && (document.activeElement === document.body ||
            rootRef.current?.contains(document.activeElement))) {
          request.trigger.focus({ preventScroll: true });
        }
      },
    },
  );
  const selecting = selection === request;
  useLayoutEffect(() => {
    // Activity can discard an interrupted close without running its normal
    // focus restoration. Release the row's target in both cases.
    if (!target) onExitComplete();
  }, [target, onExitComplete]);

  useLayoutEffect(() => {
    if (target && !closing && !selecting) panelRef.current?.focus({ preventScroll: true });
  }, [target, closing, selecting, panelRef]);

  useEffect(() => {
    if (closing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDismissed(request);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [request, closing]);

  useEffect(() => {
    if (selecting && textareaRef.current) {
      textareaRef.current.focus({ preventScroll: true });
      textareaRef.current.select();
    }
  }, [selecting]);

  if (!target || typeof document === "undefined") return null;

  const handleCopy = async (text: string) => {
    try {
      await copyTextToClipboard(text);
      morphyToast.success("Copied.");
      onClose();
    } catch {
      morphyToast.error("Could not copy.");
    }
  };

  const handleCopySelection = async () => {
    const field = textareaRef.current;
    if (!field) return;
    const selected = field.value.slice(field.selectionStart, field.selectionEnd);
    if (!selected) {
      setSelectionError("Select some text first.");
      return;
    }
    try {
      await copyTextToClipboard(selected);
      morphyToast.success("Copied.");
      onClose();
    } catch {
      setSelectionError("Could not copy. Use your device's Copy command.");
    }
  };

  const handleShare = async () => {
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        await navigator.share({ text: target.text });
      } catch {
        // User dismissed native share sheet.
      }
    } else {
      await handleCopy(target.text);
      return;
    }
    onClose();
  };

  // Everything but the card is outside, the empty space beside it included. The
  // layer takes the tap itself, so nothing under it is pressed.
  const outside = (event: { target: EventTarget }) =>
    !(event.target as Element).closest("[data-message-actions-card]");
  const scrollOutside = (event: { target: EventTarget }) => {
    const panel = panelRef.current;
    if (outside(event) && !(panel && panel.scrollHeight > panel.clientHeight)) onClose();
  };
  // Far enough that no tap follows: a tap must land on this layer, not under it.
  const dragOutside = (event: ReactTouchEvent<HTMLElement>) => {
    const touch = event.touches[0];
    const from = touchStartRef.current;
    if (touch && from && Math.hypot(touch.clientX - from.x, touch.clientY - from.y) > 16) scrollOutside(event);
  };

  return createPortal(
    <div
      ref={rootRef}
      inert={closing}
      aria-hidden={closing || undefined}
      style={{ pointerEvents: closing ? "none" : undefined }}
      data-testid="one-message-long-press-sheet"
      className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/55 p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]"
      onClick={(event) => {
        // A portal's events also reach the message it belongs to.
        event.stopPropagation();
        if (outside(event)) onClose();
      }}
      onContextMenu={(event) => {
        event.stopPropagation();
        if (!outside(event)) return;
        event.preventDefault();
        onClose();
      }}
      onWheel={scrollOutside}
      onTouchStart={(event) => {
        const touch = event.touches[0];
        touchStartRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
      }}
      onTouchMove={dragOutside}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        data-state={closing ? "closed" : "open"}
        aria-modal="true"
        aria-label={selecting ? "Select message text" : "Message actions"}
        className="flex max-h-full w-full max-w-[25rem] flex-col items-start gap-2.5 overflow-auto"
      >
        {selecting ? (
          <div data-message-actions-card="" className="flex w-full flex-col gap-3 rounded-[1.25rem] border border-border bg-background p-4 shadow-[0_12px_36px_rgba(0,0,0,0.24)]">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-sm font-semibold text-foreground">Select text</strong>
              <button
                type="button"
                aria-label="Back to message actions"
                onClick={() => {
                  setSelection(null);
                  setSelectionError("");
                }}
                className="relative grid h-11 w-11 touch-manipulation place-items-center overflow-hidden rounded-full text-muted-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] hover:text-foreground"
              >
                <X size={20} aria-hidden="true" />
                <MaterialRipple variant="none" effect="glass" />
              </button>
            </div>
            <p className="text-xs text-muted-foreground">Drag the handles to select text.</p>
            <textarea
              ref={textareaRef}
              aria-label="Message text"
              readOnly
              value={target.text}
              rows={Math.min(10, Math.max(3, Math.ceil(target.text.length / 35)))}
              onSelect={() => setSelectionError("")}
              className="max-h-[min(45dvh,24rem)] min-h-[5rem] w-full resize-none rounded-[0.75rem] border border-border bg-foreground/[0.05] p-3.5 text-sm leading-6 text-foreground select-text"
            />
            {selectionError ? (
              <p role="alert" className="text-xs text-destructive">
                {selectionError}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => textareaRef.current?.select()}
                className="relative inline-flex min-h-11 touch-manipulation items-center justify-center overflow-hidden rounded-full border border-border px-4 text-sm font-medium text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.06]"
              >
                Select all
                <MaterialRipple variant="none" effect="glass" />
              </button>
              <button
                type="button"
                onClick={() => void handleCopySelection()}
                className="relative inline-flex min-h-11 touch-manipulation items-center justify-center gap-2 overflow-hidden rounded-full bg-[color:var(--app-accent)] px-4 text-sm font-medium text-[color:var(--app-accent-fg)] transition-opacity motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-85"
              >
                <Copy size={18} aria-hidden="true" />
                <span>Copy</span>
                <MaterialRipple variant="none" effect="fill" />
              </button>
            </div>
          </div>
        ) : (
          <>
            {target.text ? <div
              className={cn(
                "max-w-full px-4 py-3 text-sm leading-6 [overflow-wrap:anywhere]",
                target.role === "user"
                  ? "self-end rounded-[18px_18px_6px_18px] bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)]"
                  : "rounded-[6px_18px_18px_18px] bg-background text-foreground",
              )}
            >
              {target.text}
            </div> : null}
            <div
              data-message-actions-card=""
              className={cn(
                "w-full max-w-[17rem] rounded-[1rem] border border-border bg-background p-1.5 shadow-[0_12px_36px_rgba(0,0,0,0.24)]",
                target.role === "user" && "self-end",
              )}
            >
              {onReply && target.text ? (
                <button
                  type="button"
                  onClick={() => {
                    onReply(target.text);
                    onClose();
                  }}
                  className="relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07]"
                >
                  <ArrowBendUpLeft size={20} aria-hidden="true" />
                  <span>Reply</span>
                  <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                </button>
              ) : null}
              {target.text ? <>
              <button
                type="button"
                onClick={() => void handleCopy(target.text)}
                className="relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07]"
              >
                <Copy size={20} aria-hidden="true" />
                <span>Copy</span>
                <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectionError("");
                  setSelection(request);
                }}
                className="relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07]"
              >
                <FileText className="h-5 w-5" aria-hidden="true" />
                <span>Select</span>
                <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
              </button>
              </> : null}
              {fullText && fullText.trim() !== target.text.trim() ? (
                <button
                  type="button"
                  onClick={() => void handleCopy(fullText)}
                  className="relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07]"
                >
                  <Copy size={20} aria-hidden="true" />
                  <span>Copy whole message</span>
                  <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                </button>
              ) : null}
              {target.role === "assistant" && onRate ? (
                <>
                  <button
                    type="button"
                    aria-pressed={liked}
                    onClick={() => {
                      onRate(liked ? null : "up");
                      onClose();
                    }}
                    className={cn(
                      "relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07]",
                      liked ? "font-medium text-[color:var(--app-accent)]" : "text-foreground",
                    )}
                  >
                    <ThumbsUp size={20} weight={liked ? "fill" : "regular"} aria-hidden="true" />
                    <span>Like</span>
                    <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                  </button>
                  <button
                    type="button"
                    aria-pressed={disliked}
                    onClick={() => {
                      onRate(disliked ? null : "down");
                      onClose();
                    }}
                    className={cn(
                      "relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07]",
                      disliked ? "font-medium text-[color:var(--app-accent)]" : "text-foreground",
                    )}
                  >
                    <ThumbsDown size={20} weight={disliked ? "fill" : "regular"} aria-hidden="true" />
                    <span>Dislike</span>
                    <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                  </button>
                </>
              ) : null}
              {target.role === "assistant" && onRetry ? (
                <button
                  type="button"
                  disabled={retryDisabled}
                  onClick={() => {
                    onRetry();
                    onClose();
                  }}
                  className="relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] disabled:pointer-events-none disabled:opacity-45"
                >
                  <RotateCcw className="h-5 w-5" aria-hidden="true" />
                  <span>Regenerate</span>
                  <MaterialRipple variant="none" effect="fade" disableHover disabled={retryDisabled} className="z-0" />
                </button>
              ) : null}
              {onReport ? (
                <button
                  type="button"
                  onClick={() => {
                    onReport();
                    onClose();
                  }}
                  className="relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07]"
                >
                  <Flag className="h-5 w-5" weight={reported ? "fill" : "regular"} aria-hidden="true" />
                  <span>{reported ? "Reported" : "Report response"}</span>
                  <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                </button>
              ) : null}
              {target.role === "assistant" && target.text ? (
                <button
                  type="button"
                  onClick={() => void handleShare()}
                  className="relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07]"
                >
                  <Share2 className="h-5 w-5" aria-hidden="true" />
                  <span>Share</span>
                  <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                </button>
              ) : null}
              {onDelete ? (
                <button
                  type="button"
                  aria-label={DELETE_EXCHANGE_LABEL}
                  title={DELETE_EXCHANGE_TOOLTIP}
                  onClick={() => {
                    onDelete();
                    onClose();
                  }}
                  className="relative flex min-h-11 w-full touch-manipulation items-start gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-destructive transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-destructive/10"
                >
                  <Trash2 className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span>{DELETE_EXCHANGE_LABEL}</span>
                    <span className="text-[11.5px] font-normal leading-4 text-muted-foreground">
                      {DELETE_EXCHANGE_HINT}
                    </span>
                  </span>
                  <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                </button>
              ) : null}
              <div className="mt-1.5 border-t border-border pt-1.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="relative flex min-h-11 w-full touch-manipulation items-center gap-3.5 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-muted-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] hover:text-foreground"
                >
                  <X size={20} aria-hidden="true" />
                  <span>Cancel</span>
                  <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
