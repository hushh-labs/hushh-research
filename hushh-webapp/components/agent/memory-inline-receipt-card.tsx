"use client";

import { useRef, useState } from "react";

import { MemoryAgentIcon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { useMemoryCardCurrent, type MemoryCardOrigin, type MemoryCardRow } from "./memory-card-origin";
import styles from "./memory-inline-cards.module.css";

const titles = {
  saved: "Saved to Memory",
  updated: "Memory updated",
  forgotten: "Removed from Memory",
  undone: "Memory change undone",
} as const;

export type MemoryInlineReceipt = Readonly<{
  origin: MemoryCardOrigin;
  state: keyof typeof titles;
  /** Plain text describing the acknowledged change, held only in the unlocked chat. */
  summary: string;
}>;

type Action = () => void | Promise<void>;

export type MemoryInlineReceiptCardProps = MemoryCardRow & {
  receipt: MemoryInlineReceipt;
  onView?: Action;
  onEdit?: Action;
  /** Opens the owner's confirmation flow. The host rechecks authority before any write. */
  onForget?: Action;
  onUndo?: Action;
};

/** Render inside the originating turn. Only the host may replace an acknowledged receipt. */
export function MemoryInlineReceiptCard(props: MemoryInlineReceiptCardProps) {
  const { receipt, ownerId, conversationId, turnId, timestampMs } = props;
  const { origin, state, summary } = receipt;
  const current = useMemoryCardCurrent(origin, { ownerId, conversationId, turnId, timestampMs });
  if (!current() || !Object.hasOwn(titles, state) || typeof summary !== "string" || !summary.trim()) {
    return null;
  }

  const time = new Date(origin.timestampMs);
  return (
    <section
      aria-label="Memory change"
      className={styles.card}
      data-private="true"
      data-sentry-block=""
      data-clarity-mask="true"
    >
      <header className={styles.header}>
        <MemoryAgentIcon size={20} aria-hidden="true" />
        <p className={styles.title} role="status">{titles[state]}</p>
        <time className={styles.time} dateTime={time.toISOString()}>
          {time.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
        </time>
      </header>
      <p className={styles.summary} dir="auto">{summary}</p>
      <ReceiptActions
        key={JSON.stringify([origin.ownerId, origin.conversationId, origin.turnId, origin.timestampMs, origin.id, origin.unlockGeneration, state])}
        {...props}
        current={current}
      />
    </section>
  );
}

type Label = "View" | "Edit" | "Forget" | "Undo";

function ReceiptActions({
  receipt, current, onView, onEdit, onForget, onUndo,
}: MemoryInlineReceiptCardProps & { current: () => boolean }) {
  const [pending, setPending] = useState<Label | null>(null);
  const [failed, setFailed] = useState<Label | null>(null);
  const running = useRef(false);
  const editable = receipt.state === "saved" || receipt.state === "updated";
  const actions: [Label, Action | undefined][] = [
    ["View", receipt.state !== "forgotten" ? onView : undefined],
    ["Edit", editable ? onEdit : undefined],
    ["Forget", editable ? onForget : undefined],
    ["Undo", receipt.state !== "undone" ? onUndo : undefined],
  ];
  if (!actions.some(([, action]) => action)) return null;

  async function run(label: Label, action: Action) {
    if (running.current || !current()) return;
    running.current = true;
    setFailed(null);
    setPending(label);
    try {
      await action();
    } catch {
      if (current()) setFailed(label);
    } finally {
      running.current = false;
      if (current()) setPending(null);
    }
  }

  return (
    <>
      <div className={styles.actions} role="group" aria-label="Memory actions" aria-busy={!!pending}>
        {actions.map(([label, action]) => action ? (
          <Button
            key={label}
            type="button"
            variant="bare"
            size="action"
            className={cn(styles.button, label === "Forget" && styles.danger)}
            disabled={!!pending}
            isLoading={pending === label}
            onClick={(event) => {
              event.stopPropagation();
              void run(label, action);
            }}
          >
            {failed === label ? `Retry ${label}` : label}
          </Button>
        ) : null)}
      </div>
      {failed && actions.some(([label, action]) => label === failed && action) ? (
        <p role="alert" className={styles.alert}>That didn’t work. Please try again.</p>
      ) : null}
    </>
  );
}
