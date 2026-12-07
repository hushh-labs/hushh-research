"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import type { ClientPrompt, PromptOption } from "@/lib/one-location/types";

function sameRef(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function ClarificationCard({
  prompt,
  className,
  busy,
  onAnswer,
  onConfirm,
  onCancel,
}: {
  prompt: ClientPrompt;
  className?: string;
  busy: boolean;
  onAnswer: (refs: Record<string, unknown>[]) => void;
  onConfirm: (yes: boolean) => void;
  onCancel: () => void;
}) {
  const [picked, setPicked] = useState<Record<string, unknown>[]>([]);
  const single = prompt.kind === "select" && prompt.maxSelections === 1;

  const toggle = (opt: PromptOption) => {
    if (single) {
      onAnswer([opt.ref]); // single-pick auto-answers on tap
      return;
    }
    setPicked((prev) =>
      prev.some((r) => sameRef(r, opt.ref))
        ? prev.filter((r) => !sameRef(r, opt.ref))
        : [...prev, opt.ref],
    );
  };

  return (
    <div
      data-testid="clarification-card"
      className={`${className ?? ""} rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--app-card-surface-default-solid))] p-4`}
    >
      <p className="text-sm font-medium">{prompt.question}</p>

      {prompt.kind === "select" ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {(prompt.options ?? []).map((opt) => {
            const active = picked.some((r) => sameRef(r, opt.ref));
            return (
              <button
                key={opt.label}
                type="button"
                data-testid="clarification-option"
                disabled={busy}
                onClick={() => toggle(opt)}
                className={
                  // Selection reads as accent everywhere else on this surface
                  // (the check-in list, the circle pickers, the invite sheet).
                  // `primary` is a near-black shadcn leftover that sat outside
                  // the accent family, so a chosen option did not look chosen
                  // the way a chosen anything else does — and it ignored the
                  // accent preference the rest of the screen follows.
                  //
                  // The accent carries the border and the wash only. At 12px
                  // the label has to stay `text-foreground` — accent-on-tint
                  // measures ~3.5:1, under the 4.5:1 this size needs — so
                  // selection is signalled by the ring and the fill, never by
                  // dropping the copy to a low-contrast blue.
                  "rounded-full border px-3 py-1.5 text-xs font-medium transition-colors " +
                  (active
                    ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)] text-foreground"
                    : "border-[color:var(--app-card-border-standard)] text-foreground hover:border-[color:var(--app-accent-border)]")
                }
              >
                {opt.label}
                {opt.hint ? <span className="ml-1 opacity-60">· {opt.hint}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="mt-3 grid w-full grid-cols-2 items-center gap-2">
        <Button
          data-testid="clarification-cancel"
          size="sm"
          variant="subdued"
          className="h-9 min-h-9 w-full justify-center px-3.5"
          disableHoverRipple
          disabled={busy}
          onClick={onCancel}
        >
          {prompt.cancelLabel ?? "Cancel"}
        </Button>
        {prompt.kind === "confirm" ? (
          <Button
            data-testid="clarification-confirm"
            size="sm"
            className="h-9 min-h-9 w-full justify-center px-3.5"
            isLoading={busy}
            variant={prompt.destructive ? "destructive" : "default"}
            onClick={() => onConfirm(true)}
          >
            {prompt.confirmLabel ?? "Yes"}
          </Button>
        ) : (
          <Button
            data-testid="clarification-confirm"
            size="sm"
            className="h-9 min-h-9 w-full justify-center px-3.5"
            isLoading={busy}
            disabled={busy || (!single && picked.length < (prompt.minSelections ?? 1))}
            onClick={() => onAnswer(picked)}
          >
            {prompt.confirmLabel ?? "Confirm"}
          </Button>
        )}
      </div>
    </div>
  );
}
