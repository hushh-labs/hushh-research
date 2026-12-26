"use client";

import { useState } from "react";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { Check, ChevronRight, ChevronDown } from "@/components/icons";
import { mailSyncComplete } from "@/lib/mail/mail-all-mail";
import type { MailBrief, MailHistoryChoice, SharedMailHistoryDays } from "@/lib/mail/mail-brief-client";
import { MailHero } from "./mail-hero";
import mailStyles from "./mail-workspace.module.css";
import styles from "./mail-hero.module.css";

export type OverviewBannerProps = {
  name?: string | null;
  snapshot?: {
    needsInput: number;
    initialBootstrapCompleted: boolean;
    coveredSince: number | null;
    lastSyncedAt?: number | null;
  };
  extendHistory?: (choice: MailHistoryChoice) => void;
  changeHistory?: (days: SharedMailHistoryDays) => void;
  mailboxCount?: number;
  checkingMailbox?: boolean;
  mailboxFailed?: boolean;
};

const windows = [
  ["7 days", 7],
  ["1 month", 30],
  ["3 months", 90],
  ["6 months", 180],
  ["1 year", 365],
] as const;

const dateLabel = (epoch: number) => new Date(epoch * 1000).toLocaleDateString(undefined, {
  month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
});

export function MailOverviewBanner({
  brief,
  name,
  snapshot,
  extendHistory,
  changeHistory,
  mailboxCount = 1,
  checkingMailbox,
  mailboxFailed,
  needsInput,
  reviewable,
  review,
  failed,
}: OverviewBannerProps & {
  brief?: MailBrief | null;
  /** The rows under "Needs your attention". */
  needsInput: number;
  reviewable: boolean;
  review: () => void;
  failed: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState("");
  const coverage = brief?.coverage;
  const count = brief ? needsInput : snapshot?.needsInput;
  const synced = brief?.lastSyncedAt ?? snapshot?.lastSyncedAt;
  const gaps = coverage?.uncoveredGaps ?? [];
  const initial = (coverage?.initialBootstrapCompleted ?? snapshot?.initialBootstrapCompleted) === false;
  const syncing = checkingMailbox || brief?.scanInProgress;
  const unavailable = failed || mailboxFailed;
  const complete = !!brief && !unavailable && !checkingMailbox && mailSyncComplete(brief);
  const analysisPending = !!brief?.incomplete?.length || (complete && coverage?.mayBePartial);
  const partial = unavailable || !!gaps.length || analysisPending || (!syncing && coverage?.mayBePartial);
  const customEpoch = Date.parse(custom) / 1000;
  const selectedDate = coverage?.historySince;
  const days = coverage?.windowDays ?? 7;
  const range = coverage?.mixedWindows ? "Mailboxes" : selectedDate
    ? "Since " + dateLabel(selectedDate) : "Last " + days + (days === 1 ? " day" : " days");
  const state = unavailable ? "Sync incomplete"
    : coverage?.extendingSince ? "Syncing older mail"
    : initial ? "Setting up Mail"
    : gaps.length ? "Sync incomplete"
    : complete ? range + " synced"
    : syncing ? "Checking mail"
    : coverage?.mayBePartial ? "Sync incomplete"
    : "Mail history";
  const first = name?.trim().split(/\s+/)[0];
  const canChoose = !!(extendHistory || changeHistory);
  return (
    <>
      <MailHero
        variant="overview"
        keep
        action={
          <button type="button" disabled={!reviewable} onClick={review}>
            Review emails <ChevronRight aria-hidden="true" className="size-4" />
          </button>
        }
        chip={
          <button
            type="button"
            aria-label={state === "Mail history" ? state : "Mail history, " + state}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
          >
            <span data-synced={complete}>
              <i aria-hidden="true" /><span>{state}</span><ChevronDown aria-hidden="true" className="size-4" />
            </span>
          </button>
        }
      >
        <h2>
          {count === undefined || (!count && (partial || initial || syncing)) ? (
            failed ? "Mail needs another check" : initial ? "Setting up your mailbox" : "Your mail"
          ) : (
            <>
              {first && !first.includes("@") ? first + ", " : ""}
              {count} {count === 1 ? "email needs" : "emails need"} you{partial ? <span className={styles.soFar}> so far</span> : null}
            </>
          )}
        </h2>
      </MailHero>
      {open && (
        <AdaptiveDetailSurface
          open
          onOpenChange={setOpen}
          title="Mail history"
          surfaceClassName={`${mailStyles.typography} ${mailStyles.portal}`}
          mobilePresentation="sheet"
          desktopMaxWidthClassName="sm:!max-w-[480px]"
        >
          <div className="grid gap-3 p-4 text-xs">
            {canChoose && (
              <>
                <h3 className={styles.historyPrompt}>How far back should One look for updates?</h3>
                {mailboxCount > 1 && <p>Applies to all {mailboxCount} connected mailboxes.</p>}
                <div className={styles.historyChoices}>
                  {windows.map(([label, value]) => {
                    if (!extendHistory && (value === 180 || value === 365)) return null;
                    const selected = !coverage?.mixedWindows && !selectedDate && days === value;
                    return (
                      <button
                        key={label}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          if (extendHistory) extendHistory({ days: value });
                          else if (value === 7 || value === 30 || value === 90) changeHistory?.(value);
                          setOpen(false);
                        }}
                      >
                        {label}
                        {selected && <Check aria-hidden="true" className="size-4" />}
                      </button>
                    );
                  })}
                </div>
                {extendHistory && (
                  <div className="flex items-end gap-2">
                    <label className="min-w-0 flex-1">
                      Custom date
                      <input
                        type="date"
                        className="block min-h-11 w-full rounded-[var(--mail-radius-inner)] border px-3 ui-text-input-value"
                        max={new Date().toISOString().slice(0, 10)}
                        value={custom}
                        onChange={(event) => setCustom(event.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      className="min-h-11 rounded-[var(--mail-radius-button,var(--app-radius-pill))] bg-[var(--app-accent)] px-4 text-xs text-white disabled:opacity-50"
                      disabled={!(customEpoch > 0 && customEpoch < Date.now() / 1000)}
                      onClick={() => {
                        extendHistory({ since: customEpoch });
                        setOpen(false);
                      }}
                    >
                      Use date
                    </button>
                  </div>
                )}
              </>
            )}
            {synced ? <p>Last checked {new Date(synced * 1000).toLocaleString()}</p> : null}
            {unavailable && <p role="status">Mail could not finish syncing. Try again.</p>}
            {coverage?.extendingSince && <p role="status">Checking older mail from {dateLabel(coverage.extendingSince)}.</p>}
            {analysisPending && <p role="status">Some messages still need review. Other requests may be missing.</p>}
            {gaps.map((gap, index) => (
              <p key={gap.from + "-" + index}>Missing from {dateLabel(gap.from)} to {dateLabel(gap.to)}</p>
            ))}
            {!canChoose && !synced && <p>Mail history is unavailable until this mailbox is connected.</p>}
          </div>
        </AdaptiveDetailSurface>
      )}
    </>
  );
}
