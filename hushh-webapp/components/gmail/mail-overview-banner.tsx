"use client";

import { useState } from "react";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ChevronRight, ChevronDown } from "@/components/icons";
import type { MailBrief } from "@/lib/mail/mail-brief-client";
import { MailHero } from "./mail-hero";
import styles from "./mail-hero.module.css";

export type OverviewBannerProps = {
  name?: string | null;
  snapshot?: {
    needsInput: number;
    initialBootstrapCompleted: boolean;
    coveredSince: number | null;
    lastSyncedAt?: number | null;
  };
  extendHistory?: (since: number) => void;
};

const windows = [
  ["7 days", 0],
  ["1 month", 1],
  ["3 months", 3],
  ["6 months", 6],
  ["1 year", 12],
] as const;

export function historyStart(today: Date, months: number) {
  const date = new Date(today);
  date.setUTCHours(0, 0, 0, 0);
  if (!months) date.setUTCDate(date.getUTCDate() - 7);
  else {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() - months);
    const end = new Date(date);
    end.setUTCMonth(end.getUTCMonth() + 1, 0);
    date.setUTCDate(Math.min(day, end.getUTCDate()));
  }
  return date.getTime() / 1000;
}

export function MailOverviewBanner({
  brief,
  name,
  snapshot,
  extendHistory,
  needsInput,
  review,
  failed,
}: OverviewBannerProps & {
  brief?: MailBrief | null;
  needsInput: number;
  review: () => void;
  failed: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState("");
  const coverage = brief?.coverage;
  const count = brief ? needsInput : snapshot?.needsInput;
  const since = coverage?.coveredSince ?? snapshot?.coveredSince;
  const synced = brief?.lastSyncedAt ?? snapshot?.lastSyncedAt;
  const gaps = coverage?.uncoveredGaps ?? [];
  const partial = failed || coverage?.mayBePartial || gaps.length > 0 || !!brief?.incomplete?.length;
  const initial = (coverage?.initialBootstrapCompleted ?? snapshot?.initialBootstrapCompleted) === false;
  const today = new Date();
  const history = since
    ? Math.max(1, Math.round((today.getTime() / 1000 - since) / 86400))
    : coverage?.windowDays;
  const customEpoch = Date.parse(custom) / 1000;
  const canExtend = (epoch: number) => !since || epoch < since || gaps.some((g) => g.to > epoch);
  const request = (epoch: number) => {
    if (epoch > 0 && epoch < today.getTime() / 1000 && canExtend(epoch)) {
      extendHistory?.(epoch);
      setOpen(false);
    }
  };
  const first = name?.trim().split(/\s+/)[0];
  const state = partial
    ? "Partial"
    : coverage?.extendingSince
      ? "Extending"
      : initial
        ? "Setting up"
        : synced
          ? "Synced"
          : history
            ? ""
            : "History";
  return (
    <>
      <MailHero variant="overview">
        <h2>
          {count === undefined || (!count && (partial || initial || brief?.scanInProgress)) ? (
            failed ? (
              "Mail needs another check"
            ) : initial ? (
              "Setting up your mailbox"
            ) : (
              "Your mail"
            )
          ) : (
            <>
              {first && !first.includes("@") ? first + ", " : ""}
              {count} {count === 1 ? "email needs" : "emails need"} your input{partial ? " so far" : ""}
            </>
          )}
        </h2>
        <div className={styles.links}>
          <button type="button" disabled={!needsInput} onClick={review}>
            Review emails <ChevronRight aria-hidden="true" className="size-4" />
          </button>
          <button type="button" className={styles.chip} onClick={() => setOpen(true)}>
            <span>
              {state}
              {history ? (state ? " · " : "") + history + "d history" : ""}
              <ChevronDown aria-hidden="true" className="size-4" />
            </span>
          </button>
        </div>
      </MailHero>
      {open && (
        <AdaptiveDetailSurface
          open
          onOpenChange={setOpen}
          title="Mail history"
          mobilePresentation="sheet"
          desktopMaxWidthClassName="sm:!max-w-[480px]"
        >
          <div className="grid gap-3 p-4 text-xs">
            {synced ? <p>Last checked {new Date(synced * 1000).toLocaleString()}</p> : null}
            {since ? <p>History from {new Date(since * 1000).toLocaleDateString()}</p> : null}
            {partial && <p role="status">Some mail could not be checked. Other requests may be missing.</p>}
            {gaps.map((gap) => (
              <p key={gap.from}>
                Missing from {new Date(gap.from * 1000).toLocaleDateString()} to{" "}
                {new Date(gap.to * 1000).toLocaleDateString()}
              </p>
            ))}
            {extendHistory && !initial ? (
              <>
                <h3 className="text-sm font-semibold">Extend history</h3>
                <p>Check older mail once in the background. New messages will keep arriving.</p>
                {windows.map(([label, months]) => (
                  <button
                    type="button"
                    className="min-h-11 rounded-xl bg-[var(--app-accent-tint)] text-sm disabled:opacity-50"
                    key={label}
                    disabled={!canExtend(historyStart(today, months))}
                    onClick={() => request(historyStart(today, months))}
                  >
                    {label}
                  </button>
                ))}
                <label>
                  Custom date
                  <input
                    type="date"
                    className="block min-h-11 w-full"
                    max={today.toISOString().slice(0, 10)}
                    value={custom}
                    onChange={(e) => setCustom(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="min-h-11 rounded-full bg-[var(--app-accent)] text-sm text-white disabled:opacity-50"
                  disabled={
                    !(customEpoch > 0 && customEpoch < today.getTime() / 1000 && canExtend(customEpoch))
                  }
                  onClick={() => request(customEpoch)}
                >
                  Extend history
                </button>
              </>
            ) : (
              <p>
                {initial
                  ? "You can extend history after setup."
                  : "Select a supported private mailbox to extend its history."}
              </p>
            )}
          </div>
        </AdaptiveDetailSurface>
      )}
    </>
  );
}
