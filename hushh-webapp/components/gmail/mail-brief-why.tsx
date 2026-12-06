"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ChevronLeft } from "@/components/icons";
import type { BriefEvidence } from "@/lib/mail/mail-brief-client";
import {
  MailOverviewError,
  openMailMessage,
  type OpenedOverviewMessage,
} from "@/lib/mail/mail-overview-client";
import {
  formatEvidenceDay,
  mailReadFailureCopy,
} from "@/lib/mail/mail-overview-copy";
import { readableEmailText } from "@/lib/mail/readable-email-text";
import styles from "./mail-brief.module.css";
import connectType from "@/lib/morphy-ux/ui/connect-type-scale.module.css";
import mailStyles from "./mail-workspace.module.css";

/** What a card is being asked about: its own words, and the messages behind them. */
export type WhyTarget = {
  title: string;
  /** One line saying why the card exists. Absent when a single message is opened directly. */
  reason?: string;
  evidence: BriefEvidence[];
  /** Open the one message at once, with no list in between (a confirmed sent email). */
  openFirst?: boolean;
};

type Loaded =
  | { status: "loading" }
  | { status: "ready"; message: OpenedOverviewMessage }
  | { status: "error"; error: MailOverviewError };

/** The summary is an extra on top of the email: it may arrive late, or never. */
type Summarised = { sourceId: string; status: "loading" | "ready" | "none"; text?: string };

/** The quote marked inside the message text, whatever whitespace separates its words. */
function Marked({ text, quote }: { text: string; quote: string }) {
  const parts = useMemo(() => {
    const words = quote.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return null;
    const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const match = new RegExp(escaped.join("\\s+"), "i").exec(text);
    return match ? { start: match.index, end: match.index + match[0].length } : null;
  }, [text, quote]);
  if (!parts) return <>{text}</>;
  return (
    <Fragment>
      {text.slice(0, parts.start)}
      <mark className={styles.mark} data-testid="brief-quote-mark">
        {text.slice(parts.start, parts.end)}
      </mark>
      {text.slice(parts.end)}
    </Fragment>
  );
}

/**
 * The exact messages behind a card. Each is read fresh from the connected mailbox
 * through its owner- and account-bound id, so it can only be that message in that
 * mailbox. Reading never marks mail read, labels it or completes anything.
 */
export function MailWhySheet({
  target,
  vaultOwnerToken,
  expectedAccount,
  readMessage,
  readSummary,
  onClose,
  onReconnect,
  onUnlock,
}: {
  target: WhyTarget | null;
  vaultOwnerToken: string | null;
  expectedAccount: string | null;
  /**
   * Reads one message for a mailbox the shared hub cannot serve: a private agent
   * answers from its own runtime. Absent, the shared Mail reader is used.
   */
  readMessage?: (sourceId: string, signal: AbortSignal) => Promise<OpenedOverviewMessage>;
  /**
   * A short AI summary of that message. The email itself never waits for it, and an
   * email whose summary cannot be made still opens in full.
   */
  readSummary?: (sourceId: string, signal: AbortSignal) => Promise<string>;
  onClose: () => void;
  onReconnect: () => void;
  onUnlock: () => void;
}) {
  const [viewing, setViewing] = useState<BriefEvidence | null>(null);
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [summarised, setSummarised] = useState<Summarised | null>(null);
  const [attempt, setAttempt] = useState(0);

  // A new card starts at its list, or at its one message when asked to.
  useEffect(() => {
    setViewing(target?.openFirst ? (target.evidence[0] ?? null) : null);
  }, [target]);

  const sourceId = viewing?.sourceId ?? null;
  useEffect(() => {
    if (!sourceId) return;
    if (!readMessage && !vaultOwnerToken) {
      setLoaded({ status: "error", error: new MailOverviewError("auth_missing") });
      return;
    }
    const controller = new AbortController();
    setLoaded({ status: "loading" });
    (readMessage
      ? readMessage(sourceId, controller.signal)
      : openMailMessage({ vaultOwnerToken: vaultOwnerToken as string, expectedAccount, sourceId, signal: controller.signal }).then(({ message }) => message)
    )
      .then((message) => {
        if (!controller.signal.aborted) setLoaded({ status: "ready", message });
      })
      .catch((raw: unknown) => {
        if (controller.signal.aborted) return;
        const error = raw instanceof MailOverviewError ? raw : new MailOverviewError("unknown");
        if (error.reason !== "aborted") setLoaded({ status: "error", error });
      });
    return () => controller.abort();
  }, [sourceId, vaultOwnerToken, expectedAccount, readMessage, attempt]);

  // Once the email is on screen, its summary is asked for on the side.
  const emailReady = loaded.status === "ready" && loaded.message.sourceId === sourceId;
  useEffect(() => {
    if (!sourceId || !readSummary || !emailReady) {
      setSummarised(null);
      return;
    }
    const controller = new AbortController();
    setSummarised({ sourceId, status: "loading" });
    readSummary(sourceId, controller.signal)
      .then((text) => {
        if (!controller.signal.aborted) setSummarised({ sourceId, status: "ready", text });
      })
      .catch(() => {
        if (!controller.signal.aborted) setSummarised({ sourceId, status: "none" });
      });
    return () => controller.abort();
  }, [sourceId, readSummary, emailReady]);

  const close = useCallback(() => {
    setViewing(null);
    onClose();
  }, [onClose]);

  const failure = loaded.status === "error" ? mailReadFailureCopy(loaded.error) : null;
  const message = loaded.status === "ready" && loaded.message.sourceId === sourceId ? loaded.message : null;
  const summary = summarised?.sourceId === sourceId ? summarised : null;
  // A message opened from a list has no day of its own; none is invented.
  const eyebrow = viewing
    ? [viewing.from, viewing.on ? formatEvidenceDay(viewing.on) : ""].filter(Boolean).join(" · ")
    : "Why this?";

  return (
    <AdaptiveDetailSurface
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      eyebrow={target ? eyebrow : undefined}
      headerTextOverflow="wrap"
      title={target ? (viewing && message?.subject ? message.subject : target.title) : "Why this?"}
      surfaceClassName={`${connectType.surface} ${mailStyles.typography} ${mailStyles.portal}`}
      mobilePresentation="sheet"
      desktopMaxWidthClassName="sm:!max-w-[520px]"
    >
      {target && !viewing ? (
        <div data-testid="brief-why">
          {target.reason ? <p className={styles.whyReason}>{target.reason}</p> : null}
          <ul className={styles.whyList}>
            {target.evidence.map((item) => (
              <li key={`${item.sourceId}:${item.quote}`} className={styles.whyItem}>
                <p className={styles.whyFrom}>
                  {item.role ? `${item.role === "update" ? "Later email" : "Original email"} · ` : ""}
                  {item.direction === "sent" ? "You wrote" : item.from} · {formatEvidenceDay(item.on)}
                </p>
                <p className={styles.whyQuote}>“{item.quote}”</p>
                <button
                  type="button"
                  className={styles.link}
                  onClick={() => setViewing(item)}
                  data-testid="brief-view-email"
                >
                  View email
                </button>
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
          {loaded.status === "loading" ? (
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
          {message && readSummary && summary?.status === "loading" ? (
            <section className={styles.whySection} aria-label="Summary" data-testid="brief-summary-loading">
              <p className={styles.whyLabel} role="status">Summarising…</p>
              <span className={styles.skeletonLine} />
              <span className={styles.skeletonLine} data-short="true" />
            </section>
          ) : null}
          {message && summary?.status === "ready" ? (
            <section className={styles.whySection} aria-label="Summary" data-testid="brief-summary">
              <p className={styles.whyLabel}>Summary</p>
              <p className={styles.whyBody}>{summary.text}</p>
            </section>
          ) : null}
          {message ? (
            <section className={styles.whySection} aria-label="Email">
              {readSummary ? <p className={styles.whyLabel}>Email</p> : null}
              <p className={styles.whyBody} data-testid="brief-message-body">
                <Marked text={readableEmailText(message.body)} quote={viewing.quote} />
              </p>
              {message.bodyTruncated ? <p className={styles.whyFrom}>Showing the available portion of this email.</p> : null}
            </section>
          ) : null}
        </div>
      ) : null}
    </AdaptiveDetailSurface>
  );
}
