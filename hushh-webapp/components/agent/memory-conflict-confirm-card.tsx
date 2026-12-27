"use client";

import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { useMemoryCardCurrent, type MemoryCardOrigin, type MemoryCardRow } from "./memory-card-origin";
import styles from "./memory-inline-cards.module.css";

export type MemoryConflictReview = {
  origin: MemoryCardOrigin;
  title: string;
} & (
  | { kind: "conflict"; existing: string; proposed: string }
  | { kind: "same_name"; choices: readonly { id: string; label: string; detail: string }[] }
);

export type MemoryConflictChoice = {
  origin: MemoryCardOrigin;
} & (
  | { action: "keep_existing" | "replace_with_new" }
  | { action: "choose_person"; choiceId: string }
);

export interface MemoryConflictConfirmCardProps extends MemoryCardRow {
  review: MemoryConflictReview;
  pending?: boolean;
  failed?: boolean;
  /** The caller rechecks authority before writing and replaces the review on acknowledgment. */
  onChoose: (choice: MemoryConflictChoice) => void | Promise<void>;
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim());
}

function hasDistinctOptions(review: MemoryConflictReview): boolean {
  if (!hasText(review.title)) return false;
  if (review.kind === "conflict") {
    return hasText(review.existing) && hasText(review.proposed)
      && review.existing.trim() !== review.proposed.trim();
  }
  if (review.kind !== "same_name" || !Array.isArray(review.choices)) return false;
  const ids = new Set<string>();
  const descriptions = new Set<string>();
  for (const choice of review.choices) {
    if (!choice) return false;
    const { id, label, detail } = choice;
    if (!hasText(id) || !hasText(label) || !hasText(detail)) return false;
    ids.add(id.trim());
    descriptions.add(`${label} ${detail}`.trim().replace(/\s+/g, " "));
  }
  return ids.size >= 2 && ids.size === review.choices.length && descriptions.size === ids.size;
}

export function MemoryConflictConfirmCard(props: MemoryConflictConfirmCardProps) {
  const { review, ownerId, conversationId, turnId, timestampMs } = props;
  const { origin } = review;
  const isCurrent = useMemoryCardCurrent(origin, { ownerId, conversationId, turnId, timestampMs });
  if (!isCurrent() || !hasDistinctOptions(review)) return null;

  // A different review must not inherit a pending choice or a late error.
  return (
    <ReviewOptions
      key={JSON.stringify([origin.id, ownerId, conversationId, turnId, timestampMs, origin.unlockGeneration])}
      {...props}
      isCurrent={isCurrent}
    />
  );
}

function ReviewOptions({
  review, isCurrent, onChoose, pending, failed,
}: MemoryConflictConfirmCardProps & { isCurrent: () => boolean }) {
  const heading = useId();
  const inFlight = useRef(false);
  const [phase, setPhase] = useState<"idle" | "pending" | "failed">("idle");
  const busy = pending || phase === "pending";
  const { origin } = review;

  async function choose(choice: MemoryConflictChoice) {
    if (busy || inFlight.current || !isCurrent()) return;
    inFlight.current = true;
    setPhase("pending");
    try {
      await onChoose(choice);
      if (isCurrent()) setPhase("idle");
    } catch {
      if (isCurrent()) setPhase("failed");
    } finally {
      inFlight.current = false;
    }
  }

  function option(label: string, detail: string, choice: MemoryConflictChoice) {
    const person = choice.action === "choose_person";
    const description = person ? undefined : `${heading}-${choice.action}`;
    return (
      <Button
        key={person ? choice.choiceId : choice.action}
        type="button"
        variant="bare"
        size="action"
        className={cn(styles.button, styles.option, "h-auto min-h-11 flex-col whitespace-normal")}
        disabled={busy}
        aria-label={person ? undefined : label}
        aria-describedby={description}
        onClick={(event) => {
          event.stopPropagation();
          void choose(choice);
        }}
      >
        <span className={styles.label}>{label}</span>
        <span id={description} className={cn(styles.value, "w-full")} dir="auto">{detail}</span>
      </Button>
    );
  }

  return (
    <section
      className={styles.card}
      aria-labelledby={heading}
      aria-busy={busy}
      data-private="true"
      data-sentry-block=""
      data-clarity-mask="true"
    >
      <h3 id={heading} className={styles.title}>{review.title}</h3>
      <div className={styles.choices}>
        {review.kind === "conflict" ? (
          <>
            {option("Keep existing", review.existing, { origin, action: "keep_existing" })}
            {option("Replace with new", review.proposed, { origin, action: "replace_with_new" })}
          </>
        ) : review.choices.map(({ id, label, detail }) =>
          option(label, detail, { origin, action: "choose_person", choiceId: id }),
        )}
      </div>
      {!busy && (failed || phase === "failed") && (
        <p role="alert" className={styles.alert}>Couldn’t confirm your choice. Please try again.</p>
      )}
    </section>
  );
}
