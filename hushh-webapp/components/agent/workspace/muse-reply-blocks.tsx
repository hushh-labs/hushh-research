"use client";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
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
  DELETE_EXCHANGE_LABEL,
  DELETE_EXCHANGE_TOOLTIP,
  type OneChatReplyMessageDetail,
} from "@/components/agent/workspace/message-action-bar";
import {
  splitAssistantReplyBlocks,
  wholeAssistantReplyBlock,
  type MuseReplyBlock,
} from "@/lib/agent/muse-reply-blocks";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { cn } from "@/lib/utils";

export type MessageMenuMode = "popover" | "sheet";

export type MessageMenuPoint = {
  x: number;
  y: number;
};

type MessageMenuAnchor =
  | { kind: "element"; element: HTMLElement; align: "left" | "right" }
  | { kind: "point"; point: MessageMenuPoint };

type MessageMenuCloseListener = (openedBy: symbol) => void;
const messageMenuCloseListeners = new Set<MessageMenuCloseListener>();

function subscribeMessageMenuClose(listener: MessageMenuCloseListener): () => void {
  messageMenuCloseListeners.add(listener);
  return () => {
    messageMenuCloseListeners.delete(listener);
  };
}

function broadcastMessageMenuOpen(openedBy: symbol): void {
  for (const listener of messageMenuCloseListeners) {
    listener(openedBy);
  }
}

function supportsNativeShare(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.share === "function";
}

function computeAnchoredMenuStyle(
  anchor: MessageMenuAnchor,
  menuEl: HTMLElement | null,
): CSSProperties {
  const menuWidth = menuEl?.offsetWidth || 232;
  const menuHeight = menuEl?.offsetHeight || 260;
  const viewportMargin = 12;
  const bottomSafeInset = 148;
  const topSafeInset = 72;
  const gap = 6;

  if (anchor.kind === "element") {
    const rect = anchor.element.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - bottomSafeInset;
    const spaceAbove = rect.top - topSafeInset;
    const openUpward = spaceBelow < menuHeight + gap && spaceAbove > spaceBelow;
    const preferredLeft =
      anchor.align === "left" ? rect.left : rect.right - menuWidth;
    const clampedLeft = Math.max(
      viewportMargin,
      Math.min(preferredLeft, window.innerWidth - menuWidth - viewportMargin),
    );

    if (openUpward) {
      return {
        position: "fixed",
        left: clampedLeft,
        bottom: Math.max(viewportMargin, window.innerHeight - rect.top + gap),
        zIndex: 1100,
      };
    }
    return {
      position: "fixed",
      left: clampedLeft,
      top: Math.max(
        viewportMargin,
        Math.min(rect.bottom + gap, window.innerHeight - menuHeight - viewportMargin),
      ),
      zIndex: 1100,
    };
  }

  const { x, y } = anchor.point;
  const clampedLeft = Math.max(
    viewportMargin,
    Math.min(x, window.innerWidth - menuWidth - viewportMargin),
  );
  const spaceBelow = window.innerHeight - y - viewportMargin;
  const spaceAbove = y - viewportMargin;
  const openUpward = spaceBelow < menuHeight + gap && spaceAbove > spaceBelow;

  if (openUpward) {
    return {
      position: "fixed",
      left: clampedLeft,
      bottom: Math.max(viewportMargin, window.innerHeight - y + gap),
      zIndex: 1200,
    };
  }
  return {
    position: "fixed",
    left: clampedLeft,
    top: Math.max(
      viewportMargin,
      Math.min(y + gap, window.innerHeight - menuHeight - viewportMargin),
    ),
    zIndex: 1200,
  };
}

type MessageMenuAction =
  | { kind: "reply"; label: "Reply"; onSelect: () => void }
  | { kind: "copy"; label: "Copy"; onSelect: () => void }
  | { kind: "select"; label: "Select"; onSelect: () => void }
  | { kind: "copy-all"; label: "Copy whole message"; onSelect: () => void }
  | { kind: "like"; label: "Like"; active: boolean; onSelect: () => void }
  | { kind: "dislike"; label: "Dislike"; active: boolean; onSelect: () => void }
  | { kind: "retry"; label: "Regenerate"; disabled: boolean; onSelect: () => void }
  | { kind: "report"; label: string; active: boolean; onSelect: () => void }
  | { kind: "share"; label: "Share"; onSelect: () => void }
  | { kind: "delete"; label: string; title: string; onSelect: () => void };

type BuildMessageMenuActionsInput = {
  mode: MessageMenuMode;
  role: "user" | "assistant";
  text: string;
  fullText?: string;
  includeReply: boolean;
  rating: "up" | "down" | null;
  reported: boolean;
  retryDisabled: boolean;
  onReply?: () => void;
  onCopy: (content: string) => void;
  onOpenSelect?: () => void;
  onRate?: (rating: "up" | "down" | null) => void;
  onRetry?: () => void;
  onReport?: () => void;
  onShare?: () => void;
  onDelete?: () => void;
};

function buildMessageMenuActions({
  mode,
  role,
  text,
  fullText,
  includeReply,
  rating,
  reported,
  retryDisabled,
  onReply,
  onCopy,
  onOpenSelect,
  onRate,
  onRetry,
  onReport,
  onShare,
  onDelete,
}: BuildMessageMenuActionsInput): {
  primary: MessageMenuAction[];
  destructive: Extract<MessageMenuAction, { kind: "delete" }> | null;
} {
  const primary: MessageMenuAction[] = [];
  const hasText = Boolean(text);
  const liked = rating === "up";
  const disliked = rating === "down";

  if (includeReply && onReply && hasText) {
    primary.push({ kind: "reply", label: "Reply", onSelect: onReply });
  }
  if (hasText) {
    primary.push({ kind: "copy", label: "Copy", onSelect: () => onCopy(text) });
  }
  if (mode === "sheet" && hasText && onOpenSelect) {
    primary.push({ kind: "select", label: "Select", onSelect: onOpenSelect });
  }
  if (fullText && hasText && fullText.trim() !== text.trim()) {
    primary.push({
      kind: "copy-all",
      label: "Copy whole message",
      onSelect: () => onCopy(fullText),
    });
  }
  if (role === "assistant" && onRate) {
    primary.push({
      kind: "like",
      label: "Like",
      active: liked,
      onSelect: () => onRate(liked ? null : "up"),
    });
    primary.push({
      kind: "dislike",
      label: "Dislike",
      active: disliked,
      onSelect: () => onRate(disliked ? null : "down"),
    });
  }
  if (role === "assistant" && onRetry) {
    primary.push({
      kind: "retry",
      label: "Regenerate",
      disabled: retryDisabled,
      onSelect: onRetry,
    });
  }
  if (onReport) {
    primary.push({
      kind: "report",
      label: reported ? "Reported" : "Report response",
      active: reported,
      onSelect: onReport,
    });
  }
  if (role === "assistant" && hasText && onShare && supportsNativeShare()) {
    primary.push({ kind: "share", label: "Share", onSelect: onShare });
  }

  const destructive: Extract<MessageMenuAction, { kind: "delete" }> | null = onDelete
    ? {
        kind: "delete",
        label: DELETE_EXCHANGE_LABEL,
        title: DELETE_EXCHANGE_TOOLTIP,
        onSelect: onDelete,
      }
    : null;

  return { primary, destructive };
}

const MESSAGE_ACTION_CARD_CLASSNAME =
  "min-w-[14.5rem] w-full max-w-[17rem] rounded-[1rem] border border-border bg-background p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.14)] dark:shadow-[0_12px_32px_rgba(0,0,0,0.45)]";

const MESSAGE_ACTION_ITEM_CLASSNAME =
  "relative flex min-h-11 w-full touch-manipulation items-center gap-3 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]";

function renderMessageActionIcon(action: MessageMenuAction) {
  switch (action.kind) {
    case "reply":
      return <ArrowBendUpLeft size={18} aria-hidden="true" />;
    case "copy":
    case "copy-all":
      return <Copy size={18} aria-hidden="true" />;
    case "select":
      return <FileText className="h-[18px] w-[18px]" aria-hidden="true" />;
    case "like":
      return <ThumbsUp size={18} weight={action.active ? "fill" : "regular"} aria-hidden="true" />;
    case "dislike":
      return <ThumbsDown size={18} weight={action.active ? "fill" : "regular"} aria-hidden="true" />;
    case "retry":
      return <RotateCcw className="h-[18px] w-[18px]" aria-hidden="true" />;
    case "report":
      return <Flag className="h-[18px] w-[18px]" weight={action.active ? "fill" : "regular"} aria-hidden="true" />;
    case "share":
      return <Share2 className="h-[18px] w-[18px]" aria-hidden="true" />;
    case "delete":
      return <Trash2 className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

function MessageActionList({
  primary,
  destructive,
  showCancel,
  onCancel,
  className,
}: {
  primary: MessageMenuAction[];
  destructive: Extract<MessageMenuAction, { kind: "delete" }> | null;
  showCancel: boolean;
  onCancel?: () => void;
  className?: string;
}) {
  return (
    <div
      data-message-actions-card=""
      className={cn(MESSAGE_ACTION_CARD_CLASSNAME, className)}
    >
      {primary.map((action) => {
        const isToggle = action.kind === "like" || action.kind === "dislike";
        const isActive = isToggle ? action.active : false;
        const isDisabled = action.kind === "retry" ? action.disabled : false;
        return (
          <button
            key={action.kind}
            type="button"
            aria-pressed={isToggle ? isActive : undefined}
            disabled={isDisabled}
            onClick={action.onSelect}
            className={cn(
              MESSAGE_ACTION_ITEM_CLASSNAME,
              isActive ? "font-medium text-[color:var(--app-accent)]" : "text-foreground",
              isDisabled && "disabled:pointer-events-none disabled:opacity-45",
            )}
          >
            {renderMessageActionIcon(action)}
            <span>{action.label}</span>
            <MaterialRipple variant="none" effect="fade" disableHover disabled={isDisabled} className="z-0" />
          </button>
        );
      })}
      {destructive ? (
        <div className={cn(primary.length > 0 && "mt-1 border-t border-border/70 pt-1")}>
          <button
            type="button"
            aria-label={destructive.label}
            title={destructive.title}
            onClick={destructive.onSelect}
            className="relative flex min-h-11 w-full touch-manipulation items-center gap-3 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-destructive transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/60"
          >
            {renderMessageActionIcon(destructive)}
            <span>{destructive.label}</span>
            <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
          </button>
        </div>
      ) : null}
      {showCancel && onCancel ? (
        <div className="mt-1 border-t border-border/70 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="relative flex min-h-11 w-full touch-manipulation items-center gap-3 overflow-hidden rounded-[0.625rem] px-3 py-2 text-left text-sm text-muted-foreground transition-[color,background-color,opacity] motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-foreground/[0.07] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]"
          >
            <X size={18} aria-hidden="true" />
            <span>Cancel</span>
            <MaterialRipple variant="none" effect="fade" disableHover className="z-0" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

type MuseBlockActionMenuProps = {
  id: string;
  label: string;
  text: string;
  fullText?: string;
  role: "user" | "assistant";
  messageId: string;
  conversationId?: string | null;
  menuAlign?: "left" | "right";
  rating?: "up" | "down" | null;
  reported?: boolean;
  onReport?: () => void;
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
  fullText,
  role,
  messageId,
  conversationId,
  menuAlign = "right",
  rating = null,
  reported = false,
  onReport,
  onRate,
  onRetry,
  retryDisabled = false,
  onReplyMessage,
  onDeleteMessage,
}: MuseBlockActionMenuProps) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const ownerRef = useRef(Symbol("muse-block-action-menu"));
  const openRef = useRef(open);
  openRef.current = open;
  const actionsRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Close if Activity hides this retained row while the portal is open.
  useLayoutEffect(
    () => () => {
      if (openRef.current) setOpen(false);
    },
    [],
  );

  useBackLayer(
    typeof window !== "undefined" ? window.location.pathname : "",
    open ? 100 : 0,
    () => {
      setOpen(false);
      return true;
    },
  );

  useEffect(() => {
    if (!open) return;
    const owner = ownerRef.current;
    return subscribeMessageMenuClose((openedBy) => {
      if (openedBy !== owner) setOpen(false);
    });
  }, [open]);

  useLayoutEffect(() => {
    if (!open || typeof window === "undefined") {
      setMenuStyle(null);
      return;
    }
    const trigger = triggerRef.current;
    if (!trigger) return;

    const updatePosition = () => {
      setMenuStyle(
        computeAnchoredMenuStyle(
          { kind: "element", element: trigger, align: menuAlign },
          menuRef.current,
        ),
      );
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

  const handleCopy = async (content: string) => {
    setOpen(false);
    try {
      await copyTextToClipboard(content);
      morphyToast.success("Copied.");
    } catch {
      morphyToast.error(role === "user" ? "Could not copy message." : "Could not copy response.");
    }
  };

  const handleShare = async () => {
    setOpen(false);
    if (supportsNativeShare()) {
      try {
        await navigator.share({ text });
      } catch {
        // User dismissed native share sheet.
      }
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

  const { primary, destructive } = buildMessageMenuActions({
    mode: "popover",
    role,
    text,
    fullText,
    includeReply: false,
    rating,
    reported,
    retryDisabled,
    onCopy: (content) => void handleCopy(content),
    onRate: onRate
      ? (next) => {
          setOpen(false);
          onRate(next);
        }
      : undefined,
    onRetry: onRetry
      ? () => {
          setOpen(false);
          onRetry();
        }
      : undefined,
    onReport: onReport
      ? () => {
          setOpen(false);
          onReport();
        }
      : undefined,
    onShare: () => void handleShare(),
    onDelete: onDeleteMessage ? handleDelete : undefined,
  });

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
        onClick={() => {
          setOpen((value) => {
            const next = !value;
            if (next) broadcastMessageMenuOpen(ownerRef.current);
            return next;
          });
        }}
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
            >
              <MessageActionList
                primary={primary}
                destructive={destructive}
                showCancel={false}
              />
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

type MuseBlockRowProps = {
  block: MuseReplyBlock;
  fullText?: string;
  messageId: string;
  conversationId?: string | null;
  showMenu: boolean;
  rating?: "up" | "down" | null;
  reported?: boolean;
  onReport?: () => void;
  onRate?: (rating: "up" | "down" | null) => void;
  onRetry?: () => void;
  retryDisabled?: boolean;
  onChatAction?: (prompt: string) => void;
  onReplyMessage?: (detail: OneChatReplyMessageDetail) => void;
  onDeleteMessage?: (messageId: string) => void;
  onTouchHold?: (text: string, trigger: HTMLElement, anchor?: MessageMenuPoint | null) => void;
  /** The last block of a reply that is still being written. */
  writing?: boolean;
  showCursor?: boolean;
  footer?: ReactNode;
};

function MuseBlockRow({
  block,
  fullText,
  messageId,
  conversationId,
  showMenu,
  rating,
  reported,
  onReport,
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
  const holdProps = useTouchLongPress(
    onTouchHold ? (trigger, anchor) => onTouchHold(block.plainText, trigger, anchor) : undefined,
  );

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
          fullText={fullText}
          role="assistant"
          messageId={messageId}
          conversationId={conversationId}
          menuAlign="right"
          rating={rating}
          reported={reported}
          onReport={onReport}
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
  fullText,
  messageId,
  conversationId,
  isStreaming,
  showCursor,
  showBlockMenus,
  rating,
  reported,
  onReport,
  onRate,
  onRetry,
  retryDisabled,
  onChatAction,
  onReplyMessage,
  onDeleteMessage,
  onTouchHold,
  footer,
  oneBubble = true,
}: {
  text: string;
  /** Keeps the whole reply in one bubble instead of one for each part. */
  oneBubble?: boolean;
  fullText?: string;
  messageId: string;
  conversationId?: string | null;
  isStreaming: boolean;
  showCursor: boolean;
  showBlockMenus: boolean;
  rating?: "up" | "down" | null;
  reported?: boolean;
  onReport?: () => void;
  onRate?: (rating: "up" | "down" | null) => void;
  onRetry?: () => void;
  retryDisabled?: boolean;
  onChatAction?: (prompt: string) => void;
  onReplyMessage?: (detail: OneChatReplyMessageDetail) => void;
  onDeleteMessage?: (messageId: string) => void;
  onTouchHold?: (text: string, trigger: HTMLElement, anchor?: MessageMenuPoint | null) => void;
  footer?: ReactNode;
}) {
  const blocks = useMemo(
    () => oneBubble ? wholeAssistantReplyBlock(text) : splitAssistantReplyBlocks(text),
    [oneBubble, text],
  );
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
          fullText={fullText ?? text}
          messageId={messageId}
          conversationId={conversationId}
          showMenu={showBlockMenus}
          rating={rating}
          reported={reported}
          onReport={onReport}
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

export function useTouchLongPress(
  onHold?: (trigger: HTMLElement, anchor?: MessageMenuPoint | null) => void,
) {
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
        onHold(trigger, null);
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
      const mobile = isMobileHoldViewport();
      if (!mobile) {
        // The browser's own menu still serves links, pictures, fields and selected
        // text, and Shift always reaches it.
        if (event.shiftKey || window.getSelection()?.toString() ||
            (event.target as Element).closest("a, button, img, video, audio, input, textarea, [contenteditable=true]")) return;
      }
      event.preventDefault();
      cancel();
      onHold(
        event.currentTarget,
        mobile ? null : { x: event.clientX, y: event.clientY },
      );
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
  /** Present for desktop right-click so both desktop entry points use one anchored popover. */
  anchor?: MessageMenuPoint | null;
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
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);
  const ownerRef = useRef(Symbol("message-long-press-sheet"));
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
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
  const isAnchoredPopover = Boolean(target?.anchor) && !selecting;

  useEffect(() => {
    if (closing) return;
    const owner = ownerRef.current;
    broadcastMessageMenuOpen(owner);
    return subscribeMessageMenuClose((openedBy) => {
      if (openedBy !== owner) setDismissed(request);
    });
  }, [request, closing]);

  useLayoutEffect(() => {
    // Activity can discard an interrupted close without running its normal
    // focus restoration. Release the row's target in both cases.
    if (!target) onExitComplete();
  }, [target, onExitComplete]);

  useLayoutEffect(() => {
    if (target && !closing && !selecting) panelRef.current?.focus({ preventScroll: true });
  }, [target, closing, selecting, panelRef]);

  useLayoutEffect(() => {
    if (!target?.anchor || selecting || typeof window === "undefined") {
      setPopoverStyle(null);
      return;
    }
    const anchor = target.anchor;
    const updatePosition = () => {
      setPopoverStyle(
        computeAnchoredMenuStyle({ kind: "point", point: anchor }, panelRef.current),
      );
    };
    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    return () => window.cancelAnimationFrame(raf);
  }, [target, selecting, panelRef]);

  useEffect(() => {
    if (closing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDismissed(request);
    };
    const onResize = () => {
      if (request.anchor) setDismissed(request);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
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
    if (supportsNativeShare()) {
      try {
        await navigator.share({ text: target.text });
      } catch {
        // User dismissed native share sheet.
      }
    }
    onClose();
  };

  const { primary, destructive } = buildMessageMenuActions({
    mode: isAnchoredPopover ? "popover" : "sheet",
    role: target.role,
    text: target.text,
    fullText,
    includeReply: true,
    rating,
    reported,
    retryDisabled,
    onReply: onReply
      ? () => {
          onReply(target.text);
          onClose();
        }
      : undefined,
    onCopy: (content) => void handleCopy(content),
    onOpenSelect: () => {
      setSelectionError("");
      setSelection(request);
    },
    onRate: onRate
      ? (next) => {
          onRate(next);
          onClose();
        }
      : undefined,
    onRetry: onRetry
      ? () => {
          onRetry();
          onClose();
        }
      : undefined,
    onReport: onReport
      ? () => {
          onReport();
          onClose();
        }
      : undefined,
    onShare: () => void handleShare(),
    onDelete: onDelete
      ? () => {
          onDelete();
          onClose();
        }
      : undefined,
  });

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
      data-message-menu-mode={isAnchoredPopover ? "popover" : "sheet"}
      className={cn(
        "fixed inset-0 z-[1200]",
        isAnchoredPopover
          ? "bg-transparent"
          : "flex items-center justify-center bg-black/55 p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]",
      )}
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
        style={
          isAnchoredPopover
            ? (popoverStyle ?? { position: "fixed", visibility: "hidden", zIndex: 1200 })
            : undefined
        }
        className={cn(
          "outline-none focus:outline-none",
          isAnchoredPopover
            ? "w-max max-w-[calc(100vw-24px)]"
            : "flex max-h-full w-full max-w-[25rem] flex-col items-start gap-2.5 overflow-auto",
        )}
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
        ) : isAnchoredPopover ? (
          <MessageActionList
            primary={primary}
            destructive={destructive}
            showCancel={false}
          />
        ) : (
          <>
            {target.text ? (
              <div
                className={cn(
                  "max-w-full px-4 py-3 text-sm leading-6 [overflow-wrap:anywhere]",
                  target.role === "user"
                    ? "self-end rounded-[18px_18px_6px_18px] bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)]"
                    : "rounded-[6px_18px_18px_18px] bg-background text-foreground",
                )}
              >
                {target.text}
              </div>
            ) : null}
            <MessageActionList
              primary={primary}
              destructive={destructive}
              showCancel
              onCancel={onClose}
              className={cn(
                "shadow-[0_12px_36px_rgba(0,0,0,0.24)]",
                target.role === "user" && "self-end",
              )}
            />
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
