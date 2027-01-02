"use client";

import { useLayoutEffect, useRef, type ClipboardEventHandler, type ComponentProps, type FormEventHandler, type ReactNode, type RefObject } from "react";
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group";
import { Loader2, Send } from "@/components/icons";
import { cn } from "@/lib/utils";
import { ShellActionSurface } from "./shell-action-surface";

const EDITOR_CLASS = "min-w-0 overflow-y-auto overscroll-contain leading-6 [overflow-wrap:anywhere] [scroll-margin-bottom:calc(var(--kb-height,0px)+3rem)]";

/**
 * Shared text-entry behavior for One local chat, connection, and Circle conversations. `pill` draws
 * its own border around the whole row. The default has none, for a host that already sits in one.
 */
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
  variant = "default",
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
  variant?: "default" | "pill";
}) {
  const internalEditor = useRef<HTMLTextAreaElement>(null);
  const editor = editorRef ?? internalEditor;

  useLayoutEffect(() => {
    if (!editor.current || !visible) return;
    editor.current.style.height = "auto";
    // CSS owns minimum, maximum and keyboard-constrained geometry in each host.
    editor.current.style.height = `${editor.current.scrollHeight}px`;
  }, [editor, value, visible]);

  const pill = variant === "pill";
  const editorProps: ComponentProps<"textarea"> = {
    "aria-label": label,
    placeholder,
    value,
    maxLength,
    onPaste,
    onBeforeInput,
    "aria-describedby": describedBy,
    rows: 1,
    readOnly: busy || locked,
    "aria-readonly": busy || locked,
    onChange: (event) => {
      if (onChange(event.target.value) === false) event.currentTarget.value = value;
    },
    onKeyDown: (event) => {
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
    },
  };
  const sendProps = { type: "submit", "aria-label": sendLabel, disabled: busy || sendDisabled } as const;
  const iconSize = pill ? "size-4" : "size-5";
  const sendIcon = busy ? (
    <Loader2 aria-hidden="true" className={cn(iconSize, "animate-spin motion-reduce:animate-none")} />
  ) : (
    <Send aria-hidden="true" className={iconSize} />
  );

  return (
    <form
      data-conversation-composer
      className={pill
        ? "flex min-h-12 w-full min-w-0 items-center gap-1.5 rounded-3xl border border-[color:color-mix(in_oklab,var(--foreground)_12%,transparent)] bg-[color:var(--app-card-surface-default-solid,var(--background))] px-2 py-[5px] shadow-[0_4px_20px_-8px_rgba(15,23,42,0.12)] transition-[border-color,box-shadow] focus-within:border-[color:var(--app-accent)]/45 focus-within:ring-2 focus-within:ring-[color:var(--app-accent)]/15 dark:shadow-none"
        : "flex min-w-0 items-end gap-2"}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || sendDisabled) return;
        editor.current?.focus({ preventScroll: true });
        onSend();
      }}
    >
      {leadingAction}
      {pill ? (
        <textarea
          ref={editor}
          {...editorProps}
          // Under 16px, iOS zooms the page when the field gets focus.
          className={cn(EDITOR_CLASS, "min-h-9 max-h-[max(2.25rem,min(8rem,calc(100dvh-var(--kb-height,0px)-var(--app-safe-area-top-effective,0px)-12rem)))] flex-1 resize-none border-0 bg-transparent px-2 py-1.5 text-base text-foreground outline-none placeholder:text-muted-foreground/80 sm:text-[15px]")}
        />
      ) : (
        <InputGroup className="min-h-11 min-w-0 flex-1 rounded-3xl bg-background shadow-none">
          <InputGroupTextarea
            ref={editor}
            {...editorProps}
            className={cn(EDITOR_CLASS, "min-h-11 max-h-[max(2.75rem,min(8rem,calc(100dvh-var(--kb-height,0px)-var(--app-safe-area-top-effective,0px)-12rem)))] px-4 py-2.5 text-base md:text-base")}
          />
        </InputGroup>
      )}
      {trailingAction}
      {!showSend ? emptyAction : pill ? (
        <button
          {...sendProps}
          className="grid size-9 shrink-0 place-items-center rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] transition-[opacity,background-color] hover:bg-[color:var(--app-accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {sendIcon}
        </button>
      ) : (
        <ShellActionSurface {...sendProps} variant="accent" rippleEffect="fill" className="size-11">
          {sendIcon}
        </ShellActionSurface>
      )}
    </form>
  );
}
