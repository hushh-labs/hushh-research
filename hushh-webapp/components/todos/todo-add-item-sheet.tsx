"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { useExitPresence } from "@hushh/morphy/ui/hooks/use-exit-presence";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { usePathname } from "next/navigation";
import { useBackLayer } from "@/lib/navigation/back-layers";

import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@hushh/morphy/ui/button";
import type { NativeWorkspaceTaskDraft } from "@/lib/capacitor/native-workspace";
import styles from "./todo-add-item-sheet.module.css";
import { todoDueDateError } from "@/lib/todos/todo-due-date";

export type EditableTodoFields = {
  title: string;
  date: string | null;
  time: string | null;
  notes: string | null;
};

export const emptyTaskDraft = (): NativeWorkspaceTaskDraft => ({
  title: "",
  date: "",
  time: "",
  notes: "",
});

/**
 * Shared manual-task editor. Callers retain the encrypted write and their
 * own current-owner guard; this component supports either an external draft
 * (for native/workspace persistence) or internal draft state, in sheet or pane presentation.
 */
export function TodoAddItemSheet({
  draft,
  onDraftChange,
  open,
  saving,
  error,
  presentation = "sheet",
  onBackChange,
  onCloseAutoFocus,
  onOpenChange,
  onSave,
}: {
  draft?: NativeWorkspaceTaskDraft;
  onDraftChange?: (draft: NativeWorkspaceTaskDraft) => unknown;
  open: boolean;
  saving: boolean;
  error?: string | null;
  presentation?: "sheet" | "pane";
  onBackChange?: (handler: (() => boolean) | null) => void;
  onCloseAutoFocus?: () => void;
  onOpenChange: (open: boolean) => void;
  onSave: (input: EditableTodoFields) => Promise<unknown>;
}) {
  const [validationError, setValidationError] = useState<string | null>(null);
  const id = useId();
  const titleId = useId();
  const [localDraft, setLocalDraft] = useState<NativeWorkspaceTaskDraft>(emptyTaskDraft);
  const isControlled = draft !== undefined && onDraftChange !== undefined;
  const activeDraft = isControlled ? draft : localDraft;
  const { title, date, time, notes } = activeDraft;
  const liveDueDateError = date || time ? todoDueDateError(date || null, time || null) : null;
  const activeError = error || validationError || liveDueDateError;
  const [notesOpen, setNotesOpen] = useState(() => !!activeDraft.notes);
  const pathname = usePathname() ?? "/one/todos";
  const back = useCallback(() => {
    if (!open) return false;
    if (!saving) onOpenChange(false);
    return true;
  }, [open, saving, onOpenChange]);
  useBackLayer(pathname, presentation === "pane" && open ? 4 : 0, back);
  useLayoutEffect(() => {
    if (presentation !== "pane" || !open) return;
    onBackChange?.(back);
    return () => onBackChange?.(null);
  }, [presentation, open, onBackChange, back]);

  useEffect(() => {
    if (!open) {
      setValidationError(null);
      setNotesOpen(false);
      if (!isControlled) setLocalDraft(emptyTaskDraft());
      return;
    }
    if (!isControlled) {
      setLocalDraft(emptyTaskDraft());
      setNotesOpen(false);
    } else if (draft.notes) {
      setNotesOpen(true);
    }
  }, [open, isControlled, draft?.notes]);

  const updateDraft = (patch: Partial<NativeWorkspaceTaskDraft>) => {
    setValidationError(null);
    const next = { ...activeDraft, ...patch };
    if (isControlled) {
      onDraftChange(next);
    } else {
      setLocalDraft(next);
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!title.trim() || saving) return;
    const invalid = todoDueDateError(date || null, time || null);
    if (invalid) { setValidationError(invalid); return; }
    await onSave({
      title: title.trim(),
      date: date || null,
      time: time || null,
      notes: notes.trim() || null,
    });
  };

  const form = (
    <form
      className={presentation === "pane" ? styles.form : styles.scheduleForm}
      onSubmit={(event) => void submit(event)}
    >
      {presentation === "pane" ? (
        <header className={styles.paneHeader}>
          <h3 id={titleId} data-one-type-role="title" className={`${styles.paneTitle} [--one-type-title-size:20px] [--one-type-title-line:28px]`}>Add item</h3>
        </header>
      ) : (
        <SheetHeader className="px-5 pb-3 pt-2 text-left">
          <SheetTitle className="text-one-title tracking-[-0.02em]">
            Add item
          </SheetTitle>
          <SheetDescription className="sr-only">
            This stays encrypted in Agent One.
          </SheetDescription>
        </SheetHeader>
      )}
      <div className={presentation === "pane" ? styles.body : "space-y-4 px-5 pb-2"}>
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-title`} className="sr-only">
            Title
          </Label>
          <Input
            id={`${id}-title`}
            autoFocus
            value={title}
            onChange={(event) => updateDraft({ title: event.target.value })}
            disabled={saving}
            placeholder="What do you want to do?"
            maxLength={240}
          />
        </div>
        <div className={styles.schedule}>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor={`${id}-date`} data-one-type-role="label">Due date</Label>
            <Input
              id={`${id}-date`}
              type="date"
              value={date}
              aria-invalid={Boolean(liveDueDateError)}
              aria-describedby={activeError ? `${id}-error` : undefined}
              onChange={(event) => updateDraft({ date: event.target.value })}
              disabled={saving}
              className={styles.scheduleInput}
            />
          </div>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor={`${id}-time`} data-one-type-role="label">Due time</Label>
            <Input
              id={`${id}-time`}
              type="time"
              value={time}
              aria-invalid={Boolean(liveDueDateError)}
              aria-describedby={activeError ? `${id}-error` : undefined}
              onChange={(event) => updateDraft({ time: event.target.value })}
              disabled={saving}
              className={styles.scheduleInput}
            />
          </div>
        </div>
        <p data-one-type-role="caption" className="text-one-caption text-muted-foreground">A due date does not send a reminder or run work automatically.</p>
        {notesOpen ? (
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-notes`} data-one-type-role="label">Notes</Label>
            <Textarea
              id={`${id}-notes`}
              autoFocus
              value={notes}
              onChange={(event) => updateDraft({ notes: event.target.value })}
              disabled={saving}
              placeholder="Add a detail"
              maxLength={1200}
              className="min-h-22 resize-none"
            />
          </div>
        ) : (
          <Button
            type="button"
            variant="none"
            effect="fade"
            size="compact"
            className="!px-0"
            disabled={saving}
            onClick={() => setNotesOpen(true)}
          >
            Add a note
          </Button>
        )}
      </div>
      {activeError ? (
        <p id={`${id}-error`} role="alert" data-one-type-role="caption" className="shrink-0 px-4 pt-3 text-one-caption text-destructive">
          {activeError}
        </p>
      ) : null}
      <SheetFooter className="shrink-0 flex-row items-center justify-end gap-2 px-4 pt-4">
        <Button
          type="button"
          variant="none"
          effect="fill"
          disabled={saving}
          onClick={() => onOpenChange(false)}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="prominent"
          disabled={saving || !title.trim() || Boolean(liveDueDateError)}
          loading={saving}
        >
          Save
        </Button>
      </SheetFooter>
    </form>
  );

  if (presentation === "pane") {
    return (
      <TodoEditorPane titleId={titleId} back={back} onCloseAutoFocus={onCloseAutoFocus}>
        {open ? form : null}
      </TodoEditorPane>
    );
  }

  return (
    <Sheet
      modal
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
    >
      <SheetContent
        data-one-type-scale="16-14-12"
        side="bottom"
        className="mx-auto max-w-none gap-0 rounded-t-[var(--app-card-radius-feature)] border-0 bg-[color:var(--app-card-surface-default-solid)] p-0 sm:bottom-[max(1.5rem,var(--kb-height,0px))] sm:max-w-[560px] sm:rounded-[18px]"
        showCloseButton={!saving}
      >
        {form}
      </SheetContent>
    </Sheet>
  );
}

// Keep the last rendered form during exit while the draft owner still clears
// its state on close. The preview unmounts this entire editor on session loss.
function TodoEditorPane({ titleId, back, onCloseAutoFocus, children }: {
  titleId: string;
  back: () => boolean;
  onCloseAutoFocus?: () => void;
  children: ReactElement | null;
}) {
  const restoreFocus = useRef(false);
  const { target, closing, rootRef } = useExitPresence(children, {
    scope: titleId,
    preset: "fade",
    onExitComplete: () => { restoreFocus.current = true; },
  });

  // A reversal reuses the input, so its mount-only autoFocus will not run.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!closing && root && !root.contains(document.activeElement)) {
      root.querySelector("input")?.focus({ preventScroll: true });
    }
  }, [closing, rootRef]);

  useEffect(() => {
    if (closing) {
      if (document.activeElement instanceof HTMLElement && rootRef.current?.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      return;
    }
    // Wait for the trap to release. A tap through the pane may already have
    // focused another control, which must keep focus.
    if (!target && restoreFocus.current && document.activeElement === document.body) {
      onCloseAutoFocus?.();
    }
    restoreFocus.current = false;
  }, [target, closing, rootRef, onCloseAutoFocus]);

  if (!target) return null;
  return (
    <FocusScope
      loop={!closing}
      trapped={!closing}
      asChild
      onUnmountAutoFocus={event => event.preventDefault()}
    >
      <div
        ref={rootRef}
        role="dialog"
        aria-labelledby={titleId}
        aria-hidden={closing || undefined}
        inert={closing}
        style={closing ? { pointerEvents: "none" } : undefined}
        data-state={closing ? "closed" : "open"}
        data-todo-editor-pane
        data-one-type-scale="16-14-12"
        className={styles.pane}
        onSubmitCapture={event => {
          if (!closing) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onKeyDown={event => {
          if (!closing && event.key === "Escape" && !event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            back();
          }
        }}
      >
        {target}
      </div>
    </FocusScope>
  );
}
