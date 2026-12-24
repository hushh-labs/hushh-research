"use client";

import { CaretLeftIcon } from "@/components/icons";
import { cn } from "@/lib/utils";

export type FirstRunSetupStep = 1 | 2 | 3 | 4;

const STEP_NUMBERS: readonly FirstRunSetupStep[] = [1, 2, 3, 4];

export function FirstRunSetupStepBar({
  step,
  canGoBack,
  onBack,
}: {
  step: FirstRunSetupStep;
  canGoBack: boolean;
  onBack: () => void;
}) {
  return (
    <div
      data-testid="first-run-setup-step-bar"
      className="space-y-2.5"
    >
      <div className="flex min-h-8 items-center justify-between gap-3">
        <div>
          {step > 1 && canGoBack ? (
            <button
              type="button"
              onClick={onBack}
              data-testid="first-run-setup-back"
              className="inline-flex min-h-9 items-center gap-1 -ml-2 rounded-lg px-2 py-1 text-xs font-medium text-[var(--app-text-secondary)] transition-colors hover:bg-black/[0.04] hover:text-foreground active:opacity-70 dark:hover:bg-white/[0.06]"
            >
              <CaretLeftIcon className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Back</span>
            </button>
          ) : (
            <span className="text-xs font-medium text-[var(--app-text-secondary)]">
              Agent One setup
            </span>
          )}
        </div>
        <span
          data-testid="first-run-setup-step-label"
          className="text-xs font-medium tabular-nums text-[var(--app-text-secondary)]"
        >
          Step {step} of 4
        </span>
      </div>

      <div
        role="progressbar"
        aria-label={`Setup progress: Step ${step} of 4`}
        aria-valuemin={1}
        aria-valuemax={4}
        aria-valuenow={step}
        data-testid="first-run-setup-progress"
        data-step={step}
        className="grid grid-cols-4 gap-1.5"
      >
        {STEP_NUMBERS.map((item) => (
          <span
            key={item}
            aria-hidden="true"
            className={cn(
              "h-1.5 rounded-full transition-colors duration-150",
              item <= step
                ? "bg-[var(--app-accent)]"
                : "bg-black/[0.08] dark:bg-white/[0.12]",
            )}
          />
        ))}
      </div>
    </div>
  );
}
