"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ChevronLeft } from "@/components/icons";
import type { BriefEvidence } from "@/lib/mail/mail-brief-client";
import type { WhyLine } from "@/lib/mail/mail-why-lines";
import {
  MailOverviewError,
  type OpenedOverviewMessage,
} from "@/lib/mail/mail-overview-client";
import { openPreparedMessage } from "@/lib/mail/prepared-message";
import {
  formatEvidenceDay,
  formatSentStamp,
  mailReadFailureCopy,
} from "@/lib/mail/mail-overview-copy";
import { MailEmailBody } from "./mail-email-body";
import styles from "./mail-brief.module.css";
import connectType from "@hushh/morphy/ui/connect-type-scale.module.css";
import mailStyles from "./mail-workspace.module.css";

/** Sealed source references can rotate. Group identical visible proof while keeping every original accessible. */
function groupEvidence(rows: readonly BriefEvidence[]) {
  const groups = new Map<string, Map<string, BriefEvidence>>();
  for (const row of rows) {
    const key = JSON.stringify([
      row.direction, row.role, row.on, row.senderAddress?.toLowerCase(), row.from.trim(),
      row.quote.trim().replace(/\s+/gu, " "),
    ]);
    const messages = groups.get(key) ?? new Map<string, BriefEvidence>();
    messages.set(row.sourceId, row);
    groups.set(key, messages);
  }
  return Array.from(groups, ([key, sources]) => ({
    key, item: [...sources.values()][0]!, copies: [...sources.values()].slice(1),
  }));
}

/** What a card is being asked about: its own words, and the messages behind them. */
export type WhyTarget = {
  title: string;
  /** One line saying why the card exists. Absent when a single message is opened directly. */
  reason?: string;
  /** What is owed, when and why it matters, each on its own labelled row. */
  lines?: WhyLine[];
  evidence: BriefEvidence[];
  /** Open the one message at once, with no list in between (a confirmed sent email). */
  openFirst?: boolean;
};

/** Opening the conversation an email belongs to, from a row, a menu or a link. The sheet below draws it. */
export const threadTarget = (title: string, source: BriefEvidence): WhyTarget => ({ title, evidence: [source], openFirst: true });

type Loaded =
  | { status: "loading" }
  | { status: "ready"; message: OpenedOverviewMessage }
  | { status: "error"; error: MailOverviewError };

/**
 * The exact messages behind a card. Each is read fresh from the connected mailbox
 * through its owner- and account-bound id, so it can only be that message in that
 * mailbox. Reading never marks mail read, labels it or completes anything.
 */
export function MailWhySheet({
  target,
  vaultOwnerToken,
  expectedAccount,
  thread,
  onClose,
  onReconnect,
  onUnlock,
}: {
  target: WhyTarget | null;
  vaultOwnerToken: string | null;
  expectedAccount: string | null;
  /** Draws the conversation around one message. Absent, the shared Mail reader shows that one email. */
  thread?: (source: BriefEvidence) => ReactNode;
  onClose: () => void;
  onReconnect: () => void;
  onUnlock: () => void;
}) {
  const [viewing, setViewing] = useState<BriefEvidence | null>(null);
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  // A new card starts at its list, or at its one message when asked to.
  useEffect(() => {
    setViewing(target?.openFirst ? (target.evidence[0] ?? null) : null);
  }, [target]);

  const sourceId = thread ? null : (viewing?.sourceId ?? null);
  useEffect(() => {
    if (!sourceId) return;
    if (!vaultOwnerToken) {
      setLoaded({ status: "error", error: new MailOverviewError("auth_missing") });
      return;
    }
    const controller = new AbortController();
    setLoaded({ status: "loading" });
    openPreparedMessage({ vaultOwnerToken, expectedAccount, sourceId, signal: controller.signal })
      .then((message) => {
        if (!controller.signal.aborted) setLoaded({ status: "ready", message });
      })
      .catch((raw: unknown) => {
        if (controller.signal.aborted) return;
        const error = raw instanceof MailOverviewError ? raw : new MailOverviewError("unknown");
        if (error.reason !== "aborted") setLoaded({ status: "error", error });
      });
    return () => controller.abort();
  }, [sourceId, vaultOwnerToken, expectedAccount, attempt]);

  const close = useCallback(() => {
    setViewing(null);
    onClose();
  }, [onClose]);

  const failure = loaded.status === "error" ? mailReadFailureCopy(loaded.error) : null;
  const message = loaded.status === "ready" && loaded.message.sourceId === sourceId ? loaded.message : null;
  // A message opened from a list has no day of its own; none is invented.
  const eyebrow = viewing && !thread
    ? [viewing.from, viewing.on ? formatEvidenceDay(viewing.on) : ""].filter(Boolean).join(" · ")
    : undefined;

  return (
    <AdaptiveDetailSurface
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      eyebrow={target ? eyebrow : undefined}
      headerTextOverflow="wrap"
      title={target ? (viewing && thread ? "Conversation" : viewing && message?.subject ? message.subject : target.title) : "Why am I seeing this?"}
      surfaceClassName={`${connectType.surface} ${mailStyles.typography} ${mailStyles.portal}`}
      mobilePresentation="sheet"
      desktopMaxWidthClassName="sm:!max-w-[560px]"
    >
      {target && !viewing ? (
        <div data-testid="brief-why">
          {target.reason ? <p className={styles.whyReason}>{target.reason}</p> : null}
          {target.lines?.length ? (
            <dl className={styles.whyLines}>
              {target.lines.map(({ label, text }) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{text}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          <ul className={styles.whyList}>
            {groupEvidence(target.evidence).map(({ key, item, copies }) => (
              <li key={key} className={styles.whyItem}>
                <p className={styles.whyFrom}>
                  {item.role ? `${item.role === "update" ? "Later email" : "Original email"} · ` : ""}
                  {item.direction === "sent" ? "You wrote" : item.from} · {(item.at && formatSentStamp(item.at)) || formatEvidenceDay(item.on)}
                </p>
                <p className={styles.whyQuote}>“{item.quote}”</p>
                <button
                  type="button"
                  className={styles.link}
                  onClick={() => setViewing(item)}
                  data-testid="brief-view-email"
                >
                  {thread ? "View conversation" : "View email"}
                </button>
                {copies.length > 0 && (
                  <details>
                    <summary className={styles.link}>
                      {copies.length === 1 ? "1 more copy" : `${copies.length} more copies`}
                    </summary>
                    {copies.map((copy, index) => (
                      <button key={copy.sourceId} type="button" className={styles.link} onClick={() => setViewing(copy)}>
                        View copy {index + 2}
                      </button>
                    ))}
                  </details>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {target && viewing ? (
        <div className="space-y-3" data-testid="brief-message">
          {!target.openFirst ? (
            <button type="button" className={styles.link} onClick={() => setViewing(null)}>
              <ChevronLeft aria-hidden="true" className="size-4" />
              Back
            </button>
          ) : null}
          {thread ? thread(viewing) : loaded.status === "loading" ? (
            <div className={styles.whyLoading} role="status" aria-label="Opening the email">
              <span className={styles.skeletonLine} />
              <span className={styles.skeletonLine} />
              <span className={styles.skeletonLine} data-short="true" />
            </div>
          ) : null}
          {failure ? (
            <div role="alert" className="space-y-2">
              <p className={styles.whyBody}>{failure.message}</p>
              {failure.action ? (
                <button
                  type="button"
                  className={styles.link}
                  onClick={
                    failure.action === "retry"
                      ? () => setAttempt((value) => value + 1)
                      : failure.action === "reconnect"
                        ? onReconnect
                        : onUnlock
                  }
                >
                  {failure.action === "retry" ? "Try again" : failure.action === "reconnect" ? "Reconnect" : "Unlock"}
                </button>
              ) : null}
            </div>
          ) : null}
          {message ? (
            <MailEmailBody message={message} quote={viewing.quote} />
          ) : null}
        </div>
      ) : null}
    </AdaptiveDetailSurface>
  );
}
