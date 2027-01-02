"use client";

import { useEffect, useRef, useState } from "react";
import { calendarUndoFailure, type CalendarUndo } from "@/lib/agent/calendar-undo";

import type { MailboxUndo } from "@/lib/services/email-delivery-service";

type Props<T> = {
  undo: T;
  /** Runs the Undo and shows its outcome in place of the line above. */
  onUndo: (undo: T) => Promise<void>;
};

/** Start a new edit in the composer. No provider call until the next review. */
export function GuestChangeActions({ onEdit }: { onEdit: (text: string) => void }) {
  return (
    <div className="flex flex-wrap gap-3 px-2" data-testid="calendar-forward-actions">
      {([
        ["Reschedule", "Reschedule the meeting just confirmed to "],
        ["Message guests", "Draft a message to the guests of the meeting just confirmed about "],
      ] as const).map(([label, draft]) => (
        <button key={label} type="button"
          className="min-h-11 text-sm font-semibold text-[color:var(--app-accent)] outline-none focus-visible:underline"
          onClick={() => onEdit(draft)}>{label}</button>
      ))}
    </div>
  );
}

/** Under the line that says what changed on the owner's calendar: the one tap that puts it back. */
export function CalendarUndoButton(props: Props<CalendarUndo>) {
  if (props.undo.tellsGuests !== false) return null;
  return <UndoButton {...props} title={props.undo.title} again={props.undo.action === "create"}
    testId="calendar-undo" failure={calendarUndoFailure} />;
}

export function ArchiveUndoButton(props: Props<MailboxUndo>) {
  return <UndoButton {...props} title={(props.undo.action === "trash" ? "Trash " : "Archive ") + (props.undo.count === 1 ? "1 email" : props.undo.count + " emails")}
    testId="archive-undo" failure={(error) => (error as { code?: unknown } | null)?.code === "GMAIL_MAILBOX_NOT_SENT"
      ? { text: "This didn’t reach Gmail, so nothing changed. Try again.", over: false }
      : { text: "Check Gmail before trying again. The restore wasn’t confirmed.", over: true }} />;
}

function UndoButton<T extends { expiresAt: string }>({
  undo, onUndo, again = false, title, testId, failure,
}: Props<T> & {
  title: string;
  again?: boolean;
  testId: string;
  failure: (error: unknown) => { text: string; over: boolean };
}) {
  const [state, setState] = useState<{ busy?: boolean; text?: string; over?: boolean }>({});
  const [expired, setExpired] = useState(() => !(Date.parse(undo.expiresAt) > Date.now()));
  const running = useRef(false);

  useEffect(() => {
    // A browser timer longer than about 24 days fires at once.
    const left = Math.min(Date.parse(undo.expiresAt) - Date.now(), 2 ** 31 - 1);
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, left));
    return () => window.clearTimeout(timer);
  }, [undo.expiresAt]);

  const run = async () => {
    // Two quick taps are one Undo.
    if (running.current || state.over || !(Date.parse(undo.expiresAt) > Date.now())) return;
    running.current = true;
    setState({ busy: true });
    try {
      await onUndo(undo);
      setState({ over: true });
    } catch (error) {
      setState(failure(error));
    } finally {
      running.current = false;
    }
  };

  const showButton = !state.over && (!expired || state.busy);
  if (!showButton && !state.text) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 px-2 text-xs text-foreground/70" data-testid={testId}>
      {state.text ? <span role="alert">{state.text}</span> : null}
      {showButton ? (
        <button type="button" onClick={() => { void run(); }} aria-disabled={state.busy || undefined}
          aria-label={`${again ? "Book again" : "Undo"}: ${title}`}
          className="-mx-2 inline-flex min-h-11 min-w-11 cursor-pointer items-center px-2 text-sm font-semibold text-[color:var(--app-accent)] outline-none focus-visible:underline">
          {state.busy ? (again ? "Booking" : "Undoing") : again ? "Book again" : "Undo"}
        </button>
      ) : null}
    </p>
  );
}
