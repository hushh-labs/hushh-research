/**
 * What the Overview says for each outcome. One place, so the same failure is
 * never worded two ways, and a failed read is never worded as an empty inbox.
 */

import type { MailOverviewError } from "@/lib/mail/mail-overview-client";
import type { BriefStage } from "@/lib/mail/mail-brief-client";

export type MailFailureAction = "retry" | "reconnect" | "unlock" | null;

export type MailFailureCopy = {
  message: string;
  action: MailFailureAction;
};

/** Reading a list or a message. `kept` is true when earlier rows are still shown. */
export function mailReadFailureCopy(
  error: MailOverviewError,
  options: { kept?: boolean } = {},
): MailFailureCopy {
  switch (error.reason) {
    case "auth_missing":
      return { message: "Unlock your vault to see your mail.", action: "unlock" };
    case "connect_required":
      return { message: "Connect your mail.", action: "reconnect" };
    case "reconnect_required":
      return {
        message: "Your mail connection needs attention. Reconnect to continue.",
        action: "reconnect",
      };
    case "account_changed":
      return {
        message: "Your mail account changed. Try again to see the new one.",
        action: "retry",
      };
    case "unavailable":
      return { message: "Mail isn't available for this account.", action: null };
    case "private_runtime":
      return {
        message:
          error.serverMessage ?? "Your agent runs privately. Open it directly to continue.",
        action: null,
      };
    case "source_unavailable":
    case "source_invalid":
      return {
        message: "That email can't be opened. It may have been deleted or moved.",
        action: null,
      };
    case "too_large":
      return { message: "That email is too large to show here.", action: null };
    default:
      return {
        message: options.kept
          ? "Couldn't refresh your mail. Showing what we loaded earlier."
          : "Couldn't load your mail. Try again.",
        action: "retry",
      };
  }
}

/** Preparing a reply. The server's own words explain why an email cannot be answered. */
export function mailReplyFailureCopy(error: MailOverviewError): MailFailureCopy {
  switch (error.reason) {
    case "reply_not_possible":
      return {
        message: error.serverMessage ?? "That email can't be replied to from here.",
        action: null,
      };
    case "reply_unavailable":
      return { message: "Replying from One is switched off.", action: null };
    case "source_unavailable":
    case "source_invalid":
      return {
        message: "That email can't be found now, so it can't be replied to.",
        action: null,
      };
    case "account_changed":
      return {
        message: "Your mail account changed. Go back and open the email again.",
        action: null,
      };
    case "auth_missing":
    case "connect_required":
    case "reconnect_required":
      return mailReadFailureCopy(error);
    default:
      return { message: "Couldn't prepare the reply. Try again.", action: "retry" };
  }
}

/** Mail that just arrived can look slightly ahead of a device whose clock is behind. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * A received time for a row: the clock time when it came today, then a short
 * date, with the year once it is a different one. A later date, such as a wrong sender
 * clock, shows as a date. Local to the device; the source instant is unchanged.
 */
export function formatMailTime(
  iso: string | null,
  now: Date = new Date(),
  locale?: string,
): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const age = now.getTime() - date.getTime();
  if (age >= -CLOCK_SKEW_MS && date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
  }
  if (date.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(date);
  }
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

/** The full date and time, for an opened message and the row's tooltip. */
export function formatMailMoment(
  iso: string | null,
  locale?: string,
): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
    date,
  );
}

/** When the list on screen was read, as a clock time on this device. Null before any read. */
export function formatUpdatedTime(fetchedAtMs: number, locale?: string): string | null {
  if (!fetchedAtMs || !Number.isFinite(fetchedAtMs)) return null;
  return new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(new Date(fetchedAtMs));
}

export const NO_AI_CREDIT =
  "Your AI key has no credit left. Add credit with your AI provider, then try again.";

/** Reading the brief. A failed or slow check is never worded as "nothing needs you". */
export function mailBriefFailureCopy(
  error: MailOverviewError,
  options: { kept?: boolean } = {},
): MailFailureCopy {
  switch (error.reason) {
    case "brief_unavailable":
      return {
        message: options.kept
          ? "Couldn't refresh. Showing what One found earlier."
          : "One couldn't check your mail just now. Try again.",
        action: "retry",
      };
    case "no_credit":
      return { message: NO_AI_CREDIT, action: "retry" };
    case "brief_busy":
      return {
        message: "One is already checking your mail. Try again in a moment.",
        action: "retry",
      };
    default:
      return mailReadFailureCopy(error, options);
  }
}

/** A message's day as every Mail row shows one, e.g. "Nov 20", with the year when it is another one. */
export function formatEvidenceDay(day: string, now: Date = new Date()): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.getTime())) return day;
  const sameYear = Number(match[1]) === now.getFullYear();
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" }).format(date);
}

/** When an email was sent, e.g. "Nov 22, 9:38 AM", in the viewer's own time zone. */
export function formatSentStamp(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(date);
}


/** What the owner reads while the brief is built: the step the hub is on, in plain words. */
export function briefStageLine(stage: BriefStage | null): string {
  if (!stage || stage.stage === "connecting") return "Checking recent mail…";
  if (stage.stage === "reading") return "Reading your recent mail…";
  return stage.messages
    ? `Working out what needs you across ${stage.messages.toLocaleString("en-US")} messages…`
    : "Working out what needs you…";
}
