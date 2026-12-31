"use client";

import { useState, type ReactNode } from "react";

import { Sheet, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { AdaptiveSheetContent } from "@hushh/morphy/ui/task-surfaces";

/**
 * Keeps the last value on screen while its sheet slides away. `visit` changes
 * each time the sheet opens, so use it as the key of a form that must start
 * fresh. A refresh that replaces the value keeps the same visit.
 */
export function useClosingValue<T>(value: T | null): { open: boolean; shown: T | null; visit: number } {
  const open = value !== null;
  const [held, setHeld] = useState({ value, open, visit: 0 });
  if (open !== held.open || (open && value !== held.value)) {
    setHeld({ value: value ?? held.value, open, visit: held.visit + (open && !held.open ? 1 : 0) });
  }
  return { open, shown: value ?? held.value, visit: held.visit };
}

/**
 * The one frame for goal and task forms: a bottom sheet on phones, centred on
 * wide screens. The shared sheet sits on top of the keyboard and shrinks with
 * it. Place fields in TaskSurfaceBody and the save button in TaskSurfaceFooter,
 * so only the fields scroll and the button stays in view.
 */
export function GoalFormSheet({
  open,
  title,
  description,
  busy,
  onRequestClose,
  children,
}: {
  open: boolean;
  title: string;
  description: string;
  busy: boolean;
  onRequestClose: () => void;
  children: ReactNode;
}) {
  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next && !busy) onRequestClose(); }}>
      <AdaptiveSheetContent size="form" showCloseButton={!busy} data-goal-form-sheet>
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription className="sr-only">{description}</SheetDescription>
        </SheetHeader>
        {children}
      </AdaptiveSheetContent>
    </Sheet>
  );
}
