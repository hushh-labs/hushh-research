"use client";

import { useEffect, useRef, useState } from "react";
import { calendarUndoFailure, type CalendarUndo } from "@/lib/agent/calendar-undo";

type Undo = Pick<CalendarUndo, "title" | "expiresAt"> & Partial<Pick<CalendarUndo, "action" | "tellsGuests">>;
type Props<T extends Undo> = {
  undo: T;
  /** Runs the Undo and shows its outcome in place of the line above. */
  onUndo: (undo: T) => Promise<void>;
  failure?: (error: unknown) => { text: string; over: boolean };
};

/** Under the line that says what changed in the owner's calendar or mail: the one tap that puts it back. */
export function CalendarUndoButton<T extends Undo>({ undo, onUndo, failure = calendarUndoFailure }: Props<T>) {
  const [state, setState] = useState<{ busy?: boolean; text?: string; over?: boolean }>({});
  const [expired, setExpired] = useState(() => Date.parse(undo.expiresAt) <= Date.now());
  const running = useRef(false);

  useEffect(() => {
    // A browser timer longer than about 24 days fires at once.
    const left = Math.min(Date.parse(undo.expiresAt) - Date.now(), 2 ** 31 - 1);
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, left));
    return () => window.clearTimeout(timer);
  }, [undo.expiresAt]);

  const run = async () => {
    // Two quick taps are one Undo.
    if (running.current) return;
    // A page in the background runs its timers late.
    if (Date.parse(undo.expiresAt) <= Date.now()) { setExpired(true); return; }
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

  const again = undo.action === "create";
  const showButton = !state.over && (!expired || state.busy);
  // "Try again" goes away with the button it is about.
  if (!showButton && !(state.over && state.text)) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 px-2 text-xs text-foreground/70" data-testid="calendar-undo">
      {state.text ? <span role="alert">{state.text}</span> : null}
      {showButton ? (
        <button type="button" onClick={() => { void run(); }} aria-disabled={state.busy || undefined}
          aria-label={`${again ? "Book again" : "Undo"}: ${undo.title}`}
          className="-mx-2 inline-flex min-h-11 min-w-11 cursor-pointer items-center px-2 text-sm font-semibold text-[color:var(--app-accent)] outline-none focus-visible:underline">
          {state.busy ? (again ? "Booking" : "Undoing") : again ? "Book again" : "Undo"}
        </button>
      ) : null}
      {showButton && undo.tellsGuests ? <span>Guests get an update.</span> : null}
    </p>
  );
}
