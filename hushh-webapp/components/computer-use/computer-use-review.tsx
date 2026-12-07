"use client";

import { Lock, ShieldCheck } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ComputerUseReview as Review } from "@/lib/computer-use/contracts";

const COPY = {
  model_process: { title: "Allow screen processing?", action: "Allow for this task" },
  disclose: { title: "Allow this website action?", action: "Allow once" },
  session_remember: { title: "Remember this sign-in?", action: "Remember this site" },
  session_restore: { title: "Use stored sign-in?", action: "Use for this task" },
  provider_safety: { title: "Review this browser action", action: "Allow this action" },
  credential_fill: { title: "Use this saved login?", action: "Use for this sign-in" },
} as const;

/** Owner-only, transient review. Cookies and session values never reach this component. */
export function ComputerUseReview({ review, pending, open, onClose, onConfirm }: {
  review: Review;
  pending: boolean;
  open: boolean;
  onClose: () => void;
  onConfirm: (reviewId: string) => void;
}) {
  const copy = COPY[review.purpose];
  const description = review.purpose === "credential_fill"
    ? "Use the selected saved login on this website. Passwords and verification codes stay hidden from the AI model. Website actions keep their separate approvals."
    : review.purpose === "model_process"
    ? `Allow ${review.model} to process browser screens${review.details.length ? " and these selected details" : ""} for this task.`
    : review.purpose === "disclose"
      ? "Review the destination and action. Sign-in secrets stay out of this review."
      : review.purpose === "provider_safety"
        ? "The model flagged a concern. Review the action and warning before continuing."
      : review.purpose === "session_remember"
        ? "Save this site’s sign-in information encrypted in your cloud. Website expiry and logout still apply."
        : "Use stored sign-in information for this task. The website may ask you to sign in again.";

  const destinations = review.destination ? [review.destination] : review.origins;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }} modal>
      <DialogContent className="flex max-h-[min(86dvh,48rem)] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-[520px]">
        <DialogHeader className="shrink-0 border-b border-[color:var(--app-separator)] px-5 py-4 pr-12 text-left">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full border border-[color:var(--app-separator)] bg-foreground/[0.04] text-foreground"
            >
              <ShieldCheck className="size-4" />
            </span>
            <div className="min-w-0 space-y-1">
              <DialogTitle className="text-[15px] font-semibold leading-5">
                {copy.title}
              </DialogTitle>
              <DialogDescription className="text-xs leading-5 text-muted-foreground">
                {description}
                {review.resultStorage === "owner_encrypted_log"
                  ? " Save this task’s result encrypted in Agent One."
                  : ""}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-4">
          {review.taskGoal ? (
            <div className="space-y-1">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Requested goal
              </p>
              <p className="whitespace-pre-wrap break-words rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] bg-foreground/[0.025] px-3.5 py-2.5 text-sm leading-6 text-foreground">
                {review.taskGoal}
              </p>
            </div>
          ) : null}

          {destinations.length ? (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Destination
              </p>
              <div className="space-y-1.5">
                {destinations.map((origin) => (
                  <p
                    key={origin}
                    className="flex items-center gap-2 break-all rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] bg-foreground/[0.02] px-3 py-2 font-mono text-xs text-foreground"
                  >
                    <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span>{origin}</span>
                  </p>
                ))}
              </div>
            </div>
          ) : null}

          {review.details.length ? (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Details
              </p>
              <dl className="divide-y divide-[color:var(--app-separator)] rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-separator)] text-sm">
                {review.details.map(({ label, value }) => (
                  <div key={label} className="min-w-0 space-y-0.5 px-3.5 py-2.5">
                    <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
                    <dd className="whitespace-pre-wrap break-words text-sm text-foreground">{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ) : null}
        </div>

        <DialogFooter className="grid shrink-0 grid-cols-2 items-center gap-2 border-t border-[color:var(--app-separator)] bg-foreground/[0.015] px-5 py-3 sm:grid-cols-2">
          <Button
            type="button"
            variant="subdued"
            size="prominent"
            className="w-full justify-center"
            onClick={onClose}
          >
            Not now
          </Button>
          <Button
            type="button"
            variant="default"
            size="prominent"
            className="w-full justify-center"
            disabled={pending}
            onClick={() => onConfirm(review.id)}
          >
            {copy.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
