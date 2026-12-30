"use client";

import { useState } from "react";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { Check, ChevronRight, ChevronDown } from "@/components/icons";
import { mailSyncComplete } from "@/lib/mail/mail-all-mail";
import { formatMailMoment } from "@/lib/mail/mail-overview-copy";
import { localDay } from "@/lib/mail/mail-reminder-model";
import type { MailBrief, MailHistoryChoice, SharedMailHistoryDays } from "@/lib/mail/mail-brief-client";
import { zoneName } from "./mail-brief-menu";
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
  /** Going through older mail ended before it was done. */
  historyStopped?: boolean;
  /** Emails that are listed and not checked yet, in every mailbox shown. */
  unchecked?: number;
};

const windows = [
  ["Today", 1],
  ["3 days", 3],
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
  historyStopped,
  unchecked = brief?.pending?.count ?? 0,
  needsInput,
  reviewable,
  review,
  retry,
  failed,
}: OverviewBannerProps & {
  brief?: MailBrief | null;
  /** The rows under "Needs your attention". */
  needsInput: number;
  reviewable: boolean;
  review: () => void;
  /** Checks again after a sync that did not finish. */
  retry?: () => void;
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
  // The owner's own day: in the evening the UTC day is already tomorrow.
  const ownDay = localDay(new Date());
  const future = custom > ownDay || customEpoch >= Date.now() / 1000;
  const seen = brief?.scanProgress?.checked ?? 0;
  const doubtful = brief?.verification?.threads ?? 0;
  const selectedDate = coverage?.historySince;
  const days = coverage?.windowDays ?? 7;
  const today = coverage?.historyZone;
  const since = !coverage?.mixedWindows && !today && selectedDate;
  const period = days + (days === 1 ? " day" : " days");
  const range = coverage?.mixedWindows ? "Mailboxes" : today ? "Today" : since
    ? "Since " + dateLabel(since) : null;
  const state = unavailable ? "Sync incomplete"
    : coverage?.extendingSince ? "Syncing more"
    : initial ? "Setting up Mail"
    : gaps.length ? "Sync incomplete"
    : complete ? null
    : syncing ? "Checking mail"
    : coverage?.mayBePartial ? "Sync incomplete"
    : "Mail history";
  const chip = state ?? (since ? range : (range ?? period) + " synced");
  const history = state ?? (range ?? "Last " + period) + " synced";
  const first = name?.trim().split(/\s+/)[0];
  const canChoose = !!(extendHistory || changeHistory);
  return (
    <>
      <MailHero
        keep
        action={
          // Out of sight and reach until there is something to review. Its room stays, so nothing moves.
          <button type="button" style={{ visibility: reviewable ? undefined : "hidden" }} onClick={review}>
            Review <ChevronRight aria-hidden="true" className="size-4" />
          </button>
        }
        chip={
          <button
            type="button"
            aria-label={history === "Mail history" ? history : "Mail history, " + history}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
          >
            <span data-synced={complete}>
              <i aria-hidden="true" /><span>{chip}</span><ChevronDown aria-hidden="true" className="size-4" />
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
          <div className="grid gap-3 text-xs">
            {canChoose && (
              <>
                <h3 className={styles.historyPrompt}>How far back should One look for updates?</h3>
                {mailboxCount > 1 && <p>Applies to all {mailboxCount} connected mailboxes.</p>}
                <div className={styles.historyChoices}>
                  {windows.map(([label, value]) => {
                    if (!extendHistory && (value === 180 || value === 365)) return null;
                    // Only an agent that can keep these offers them.
                    if ((value === 1 || value === 3) && !(extendHistory && coverage?.historyChoices?.includes(value))) return null;
                    const selected = !coverage?.mixedWindows && !selectedDate && days === value && (value !== 1 || !!today);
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
                {coverage?.historyChoices?.includes(1) && extendHistory ? (
                  <p>Today starts at midnight, {zoneName(new Date(), today ?? undefined)}. What One already found stays, whichever you choose.</p>
                ) : null}
                {extendHistory && (
                  <div className="flex items-end gap-2">
                    <div className="relative min-w-0 flex-1">
                      <label className="block">
                        Custom date
                        <input
                          type="date"
                          className="block min-h-11 w-full items-center rounded-[var(--mail-radius-inner)] border px-3 ui-text-input-value supports-[-webkit-touch-callout:none]:flex"
                          max={ownDay}
                          value={custom}
                          onChange={(event) => setCustom(event.target.value)}
                        />
                      </label>
                      {/* An iPhone draws an empty date box blank. Other browsers show the format in it. */}
                      {custom ? null : (
                        <span aria-hidden="true" className="pointer-events-none absolute bottom-0 start-3 hidden h-11 items-center text-[var(--app-secondary-label)]! ui-text-input-value supports-[-webkit-touch-callout:none]:flex">Choose a date</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="min-h-11 rounded-[var(--mail-radius-button,var(--app-radius-pill))] bg-[var(--app-accent)] px-4 text-xs text-white disabled:opacity-50"
                      disabled={!(customEpoch > 0) || future}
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
            {future && <p role="alert">Choose a date that has already passed.</p>}
            {synced ? <p>Last checked {formatMailMoment(new Date(synced * 1000).toISOString())}</p> : null}
            {historyStopped ? (
              <p role="status">
                {coverage?.extendingSince ? `Going back to ${dateLabel(coverage.extendingSince)} stopped early.` : "Going through older mail stopped early."} What it has done is saved.
                {retry && <> <button type="button" className="min-h-11 font-semibold text-[var(--app-accent)]" onClick={() => { retry(); setOpen(false); }}>Resume</button></>}
              </p>
            ) : unavailable && (
              <p role="status">
                Mail could not finish syncing.
                {retry && <> <button type="button" className="min-h-11 font-semibold text-[var(--app-accent)]" onClick={() => { retry(); setOpen(false); }}>Try again</button></>}
              </p>
            )}
            {coverage?.extendingSince && !historyStopped && (
              <p role="status">
                Going back to {dateLabel(coverage.extendingSince)}.{seen > 0 ? ` ${seen.toLocaleString("en-US")} conversations gone through so far.` : ""} You can close this. Counts can rise until it is done.
              </p>
            )}
            {unchecked > 0 ? (
              <p role="status">One has not checked {unchecked === 1 ? "1 email" : `${unchecked.toLocaleString("en-US")} emails`} yet. A request in {unchecked === 1 ? "it" : "them"} is not listed until then.</p>
            ) : analysisPending ? (
              <p role="status">One could not be sure about {doubtful > 0 ? `${doubtful} ${doubtful === 1 ? "conversation" : "conversations"}` : "some conversations"}, so a request in {doubtful === 1 ? "it" : "them"} may be missing here.</p>
            ) : null}
            {gaps.map((gap, index) => (
              <p key={gap.from + "-" + index}>Mail from {dateLabel(gap.from)} to {dateLabel(gap.to)} has not been checked.</p>
            ))}
            {!canChoose && !synced && <p>Mail history is unavailable until this mailbox is connected.</p>}
          </div>
        </AdaptiveDetailSurface>
      )}
    </>
  );
}
