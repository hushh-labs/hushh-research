"use client";

import { Button } from "@/components/ui/button";
import { CalendarCompactAction } from "@/components/calendar/calendar-compact-action";
import calendarPresentation from "@/components/calendar/calendar-presentation.module.css";
import type { SpecialistCardProps } from "./specialist-directive-card";

type Props = Pick<
  SpecialistCardProps,
  "brand" | "confirmLabel" | "onConfirm" | "onCancel" | "busy" | "busyLabel" | "cancelWhileBusy" | "reviewPulse"
>;

export function SpecialistDirectiveActions({
  brand,
  confirmLabel,
  onConfirm,
  onCancel,
  busy,
  busyLabel,
  cancelWhileBusy,
  reviewPulse = false,
}: Props) {
  if (brand === "calendar") {
    return (
      <div className="mt-3 grid w-full grid-cols-2 items-stretch gap-2">
        <Button
          type="button"
          variant="subdued"
          size="compact"
          className={`${calendarPresentation.utility} min-h-9 w-full justify-center px-3.5`}
          onClick={onCancel}
          disabled={busy && !cancelWhileBusy}
          data-testid="specialist-directive-cancel"
        >
          Cancel
        </Button>
        <CalendarCompactAction
          className="min-h-9 w-full justify-center px-3.5"
          onClick={onConfirm}
          disabled={busy}
          data-testid="specialist-directive-confirm"
          data-review-pulse={reviewPulse ? "true" : undefined}
        >
          {busy ? busyLabel ?? "Working…" : confirmLabel}
        </CalendarCompactAction>
      </div>
    );
  }
  return (
    <div className="mt-3 grid w-full grid-cols-2 items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="subdued"
        className="h-9 min-h-9 w-full justify-center px-3.5"
        onClick={onCancel}
        disabled={busy && !cancelWhileBusy}
        data-testid="specialist-directive-cancel"
      >
        Cancel
      </Button>
      <Button
        type="button"
        size="sm"
        className="h-9 min-h-9 w-full justify-center px-3.5"
        onClick={onConfirm}
        disabled={busy}
        data-testid="specialist-directive-confirm"
        data-review-pulse={reviewPulse ? "true" : undefined}
      >
        {busy ? busyLabel ?? "Working…" : confirmLabel}
      </Button>
    </div>
  );
}
