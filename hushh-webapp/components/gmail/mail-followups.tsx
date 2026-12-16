"use client";

import { useState } from "react";

import type { BriefStage, MailBrief, ScanWindowDays } from "@/lib/mail/mail-brief-client";
import { briefStageLine, mailBriefFailureCopy } from "@/lib/mail/mail-overview-copy";
import type { BriefPart } from "@/lib/mail/use-mail-brief";
import type { VerifiedAddressPeople } from "@/lib/profile/verified-address-people";
import { AttentionCard, scanLine, type DraftRequest } from "./mail-brief";
import { MailScanWindowChoice } from "./mail-scan-window";
import type { WhyTarget } from "./mail-brief-why";
import styles from "./mail-brief.module.css";

/**
 * Every item that needs the owner, from the same read the Overview uses: no
 * second request, so "All N in Follow-ups" opens exactly those N. Requests for
 * the owner's personal details are not here: they have their own KYC screen.
 */
export function MailFollowups({
  brief,
  ownerInitial,
  mailboxAddress,
  people,
  draftBusy,
  draftFailure,
  onWhy,
  onDraft,
  onDraftIntent,
  onOpenIntent,
  stage,
  onRetry,
  onReconnect,
  onUnlock,
  scanWindow,
}: {
  brief: BriefPart<MailBrief>;
  ownerInitial: string;
  mailboxAddress?: string | null;
  people?: VerifiedAddressPeople;
  draftBusy: string | null;
  draftFailure: { key: string; message: string } | null;
  onWhy: (target: WhyTarget) => void;
  onDraft: (request: DraftRequest) => void;
  onDraftIntent?: (request: DraftRequest) => void;
  /** The owner is reaching for a card's email (hover, focus, the start of a tap). Only a hint. */
  onOpenIntent?: (sourceId: string) => void;
  /** The step the hub is on while the brief loads. */
  stage?: BriefStage | null;
  onRetry: () => void;
  onReconnect: () => void;
  onUnlock: () => void;
  /** Asked once per mailbox, here as on the Overview. */
  scanWindow?: { onChoose: (days: ScanWindowDays) => void; updating: boolean };
}) {
  const [chosen, setChosen] = useState(false);
  const items = brief.data?.attention ?? [];
  const failure = brief.error ? mailBriefFailureCopy(brief.error, { kept: Boolean(brief.data) }) : null;
  const loading = brief.status === "loading" && !brief.data;
  // Nothing is read until the owner says how far back to look, so "None waiting" would be untrue.
  if (brief.data?.window?.needed && scanWindow) {
    return (
      <div className={styles.brief} data-testid="mail-followups">
        <MailScanWindowChoice
          busy={chosen && scanWindow.updating}
          onChoose={(days) => {
            setChosen(true);
            scanWindow.onChoose(days);
          }}
        />
      </div>
    );
  }
  return (
    <div className={styles.brief} data-testid="mail-followups">
      <section className={styles.section} aria-labelledby="followups-title">
        <div className={styles.head}>
          <h2 id="followups-title" className={styles.h2}>
            Follow-ups
          </h2>
          {brief.data ? (
            <span className={styles.updated} data-testid="followups-count">
              {items.length === 0 ? "None waiting" : `${items.length} ${items.length === 1 ? "needs" : "need"} you`}
            </span>
          ) : null}
        </div>
        {loading ? (
          <>
            <div className={styles.skeleton} aria-busy="true" aria-label="Checking your recent mail" />
            {stage && stage.stage !== "connecting" ? <p className={styles.state} role="status">{briefStageLine(stage)}</p> : null}
          </>
        ) : null}
        {failure ? (
          <div className={styles.state} role="alert">
            <p>{failure.message}</p>
            {failure.action ? (
              <button
                type="button"
                className={styles.link}
                onClick={
                  failure.action === "retry" ? onRetry : failure.action === "reconnect" ? onReconnect : onUnlock
                }
              >
                {failure.action === "retry" ? "Try again" : failure.action === "reconnect" ? "Reconnect" : "Unlock"}
              </button>
            ) : null}
          </div>
        ) : null}
        {items.length ? (
          <ul className={styles.cards} data-testid="followups-list">
            {items.map((item) => (
              <AttentionCard
                key={item.id}
                item={item}
                ownerInitial={ownerInitial}
                mailboxAddress={mailboxAddress}
                people={people}
                busy={draftBusy === item.id}
                failure={draftFailure?.key === item.id ? draftFailure.message : null}
                onWhy={onWhy}
                onDraft={onDraft}
                onDraftIntent={onDraftIntent}
                onOpenIntent={onOpenIntent}
              />
            ))}
          </ul>
        ) : null}
        {brief.data?.scanInProgress && !failure && !items.length ? (
          <div className={styles.state} role="status">
            <p>{scanLine(brief.data)}</p>
          </div>
        ) : null}
        {brief.data && !brief.data.scanInProgress && !brief.data.incomplete?.includes("attention") && !items.length ? (
          <div className={styles.state} role="status">
            <p>Nothing is waiting on you right now.</p>
          </div>
        ) : null}
      </section>
    </div>
  );
}
