"use client";

import { useLayoutEffect, useRef, type ClipboardEventHandler, type FormEventHandler, type ReactNode, type RefObject } from "react";
import { Loader2, Send } from "@/components/icons";
import { cn } from "@/lib/utils";

/** Shared text-entry behavior for One local chat, connection, and Circle conversations. */
export function ConversationComposer({
  value,
  onChange,
  onSend,
  maxLength,
  label = "Message",
  placeholder = "Message",
  busy = false,
  locked = false,
  sendDisabled = false,
  sendLabel = "Send message",
  visible = true,
  leadingAction,
  trailingAction,
  emptyAction,
  showSend = true,
  editorRef,
  onPaste,
  onBeforeInput,
  describedBy,
}: {
  value: string;
  onChange: (value: string) => void | boolean;
  onSend: () => void;
  maxLength: number;
  label?: string;
  placeholder?: string;
  busy?: boolean;
  locked?: boolean;
  sendDisabled?: boolean;
  sendLabel?: string;
  visible?: boolean;
  leadingAction?: ReactNode;
  trailingAction?: ReactNode;
  emptyAction?: ReactNode;
  showSend?: boolean;
  editorRef?: RefObject<HTMLTextAreaElement | null>;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
  onBeforeInput?: FormEventHandler<HTMLTextAreaElement>;
  describedBy?: string;
}) {
  const internalEditor = useRef<HTMLTextAreaElement>(null);
  const editor = editorRef ?? internalEditor;

  useLayoutEffect(() => {
    if (!editor.current || !visible) return;
    editor.current.style.height = "auto";
    // CSS owns minimum, maximum and keyboard-constrained geometry in each host.
    editor.current.style.height = `${editor.current.scrollHeight}px`;
  }, [editor, value, visible]);

  return (
    <form
      data-conversation-composer
      className="flex min-h-[52px] w-full min-w-0 items-center gap-1.5 rounded-[26px] border border-[color:color-mix(in_oklab,var(--foreground)_12%,transparent)] bg-[color:var(--app-card-surface-default-solid,var(--background))] px-2 py-1.5 shadow-[0_4px_20px_-8px_rgba(15,23,42,0.12)] transition-[border-color,box-shadow] focus-within:border-[color:var(--app-accent)]/45 focus-within:ring-2 focus-within:ring-[color:var(--app-accent)]/15 dark:shadow-none"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || sendDisabled) return;
        editor.current?.focus({ preventScroll: true });
        onSend();
      }}
    >
      {leadingAction ? (
        <div className="flex shrink-0 items-center">{leadingAction}</div>
      ) : null}

      <textarea
        ref={editor}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        maxLength={maxLength}
        onPaste={onPaste}
        onBeforeInput={onBeforeInput}
        aria-describedby={describedBy}
        rows={1}
        readOnly={busy || locked}
        aria-readonly={busy || locked}
        className="min-h-9 max-h-[max(2.25rem,min(8rem,calc(100dvh-var(--kb-height,0px)-var(--app-safe-area-top-effective,0px)-12rem)))] min-w-0 flex-1 resize-none overflow-y-auto overscroll-contain border-0 bg-transparent px-2 py-1.5 text-[15px] leading-6 text-foreground outline-none placeholder:text-muted-foreground/80 [overflow-wrap:anywhere] [scroll-margin-bottom:calc(var(--kb-height,0px)+3rem)]"
        onChange={(event) => {
          if (onChange(event.target.value) === false) event.currentTarget.value = value;
        }}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229 &&
            window.matchMedia("(pointer: fine)").matches
          ) {
            event.preventDefault();
            if (!busy && !sendDisabled) event.currentTarget.form?.requestSubmit();
          }
        }}
      />

      {trailingAction ? (
        <div className="flex shrink-0 items-center gap-1">{trailingAction}</div>
      ) : null}

      {showSend ? (
        <button
          type="submit"
          aria-label={sendLabel}
          disabled={busy || sendDisabled}
          className={cn(
            "grid size-9 shrink-0 place-items-center rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] transition-[opacity,background-color] hover:bg-[color:var(--app-accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50 disabled:cursor-not-allowed disabled:opacity-45",
          )}
        >
          {busy ? (
            <Loader2 aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
          ) : (
            <Send aria-hidden="true" className="size-4" />
          )}
        </button>
      ) : (
        emptyAction
      )}
    </form>
  );
}
