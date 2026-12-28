import type { RedactedCalendarEvent } from "@/lib/calendar/use-calendar-upcoming-events";
import type { GmailNudge } from "@/lib/services/gmail-receipts-service";
import { memoryV2PageHasText, type MemoryV2Page } from "@/lib/pkm/memory-v2";

/** The two halves of Feed: suggestions made for the owner, and what is waiting on them. */
export type FeedTab = "for-you" | "notifications";

/**
 * What For you knows about the owner's memory. "unknown" covers a locked
 * vault, a load in progress, a failed read and the older single-file format:
 * none of those may claim the owner has told One nothing.
 */
export type ForYouMemory = "empty" | "has-memory" | "unknown";

export function forYouMemoryState(params: {
  format: "v1" | "v2" | null;
  pages: readonly Pick<MemoryV2Page, "body">[];
  loading: boolean;
  failed: boolean;
}): ForYouMemory {
  if (params.format !== "v2" || params.loading || params.failed) return "unknown";
  return params.pages.some((page) => memoryV2PageHasText(page.body)) ? "has-memory" : "empty";
}

/** A Calendar card in For you: still to come today, or the next days when today is done. */
export type ForYouCard = {
  id: string;
  kind: "today" | "upcoming";
  source: string;
  title: string;
  when: string;
  /** Epoch ms; all-day events start at local midnight. */
  startsAt: number;
  endsAt: number;
  conferenceUrl?: string;
};

const MAX_TODAY_CARDS = 4;

function instant(value: { dateTime?: string; date?: string } | null): { at: number; allDay: boolean } | null {
  if (value?.dateTime) {
    const at = Date.parse(value.dateTime);
    return Number.isFinite(at) ? { at, allDay: false } : null;
  }
  if (value?.date && /^\d{4}-\d{2}-\d{2}$/.test(value.date)) {
    const [year, month, day] = value.date.split("-").map(Number);
    return { at: new Date(year!, month! - 1, day!).getTime(), allDay: true };
  }
  return null;
}

function sameLocalDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

function clock(at: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(at);
}

/**
 * Today's remaining Calendar events as For you cards: cancelled and finished
 * events leave, the rest are ordered by start and capped so the tab stays a
 * short read rather than a second calendar.
 */
export function todayCalendarCards(
  events: readonly RedactedCalendarEvent[],
  now: number,
  locale?: string,
): ForYouCard[] {
  const cards: ForYouCard[] = [];
  events.forEach((event, index) => {
    if (event.status === "cancelled") return;
    const start = instant(event.start);
    if (!start) return;
    const end = instant(event.end);
    // Calendar's all-day end date is exclusive: midnight after the last day.
    const endsAt = end ? end.at : start.at + (start.allDay ? 86_400_000 : 3_600_000);
    if (endsAt <= now) return;
    // An event that began on an earlier day and is still running counts as today's.
    if (!sameLocalDay(start.at, now) && start.at > now) return;
    const title = event.title?.trim() || "Untitled event";
    const when = start.allDay
      ? "All day"
      : end && !end.allDay
        ? `${clock(start.at, locale)} – ${clock(end.at, locale)}`
        : clock(start.at, locale);
    cards.push({
      id: `calendar:${event.id ?? `${start.at}:${index}`}`,
      kind: "today",
      source: "From Calendar",
      title,
      when: event.conferenceUrl ? `${when} · Google Meet` : when,
      startsAt: start.at,
      endsAt,
      ...(event.conferenceUrl ? { conferenceUrl: event.conferenceUrl } : {}),
    });
  });
  return cards
    .sort((a, b) => a.startsAt - b.startsAt || a.title.localeCompare(b.title))
    .slice(0, MAX_TODAY_CARDS);
}

const MAX_UPCOMING_CARDS = 3;
const UPCOMING_DAYS = 7;

function dayLabel(at: number, now: number, locale?: string): string {
  const day = new Date(at);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (sameLocalDay(at, tomorrow.getTime())) return "Tomorrow";
  return new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short" }).format(day);
}

/**
 * The next Calendar events after today, within a week, for an owner whose day
 * holds nothing more: Feed then still shows what is coming instead of nothing.
 */
export function upcomingCalendarCards(
  events: readonly RedactedCalendarEvent[],
  now: number,
  locale?: string,
): ForYouCard[] {
  const endOfToday = new Date(now);
  endOfToday.setHours(24, 0, 0, 0);
  const horizon = endOfToday.getTime() + UPCOMING_DAYS * 86_400_000;
  const cards: ForYouCard[] = [];
  events.forEach((event, index) => {
    if (event.status === "cancelled") return;
    const start = instant(event.start);
    if (!start || start.at < endOfToday.getTime() || start.at >= horizon) return;
    const end = instant(event.end);
    const endsAt = end ? end.at : start.at + (start.allDay ? 86_400_000 : 3_600_000);
    const time = start.allDay
      ? "All day"
      : end && !end.allDay
        ? `${clock(start.at, locale)} – ${clock(end.at, locale)}`
        : clock(start.at, locale);
    const when = `${dayLabel(start.at, now, locale)} · ${time}`;
    cards.push({
      id: `calendar:${event.id ?? `${start.at}:${index}`}`,
      kind: "upcoming",
      source: "From Calendar",
      title: event.title?.trim() || "Untitled event",
      when: event.conferenceUrl ? `${when} · Google Meet` : when,
      startsAt: start.at,
      endsAt,
      ...(event.conferenceUrl ? { conferenceUrl: event.conferenceUrl } : {}),
    });
  });
  return cards
    .sort((a, b) => a.startsAt - b.startsAt || a.title.localeCompare(b.title))
    .slice(0, MAX_UPCOMING_CARDS);
}

/** Mail waiting on the owner, for one For you card. Shown on this device only. */
export type ForYouInbox = {
  count: number;
  /** The newest few: who wrote and the subject. */
  lines: { id: string; from: string; subject: string }[];
};

export function inboxSummary(nudges: readonly GmailNudge[]): ForYouInbox | null {
  const waiting = nudges
    .filter((nudge) => nudge.type === "needs_reply")
    .sort((a, b) => (Date.parse(b.received_at ?? "") || 0) - (Date.parse(a.received_at ?? "") || 0));
  if (!waiting.length) return null;
  return {
    count: waiting.length,
    lines: waiting.slice(0, 2).map((nudge) => ({
      id: nudge.thread_id || nudge.message_id,
      from: nudge.sender?.trim() || nudge.sender_email?.split("@")[0] || "Someone",
      subject: nudge.title?.trim() || "(no subject)",
    })),
  };
}

export function inboxTitle(count: number): string {
  return count === 1 ? "1 email needs your reply" : `${count > 99 ? "99+" : count} emails need your reply`;
}

/** True from 10 minutes before a call until it ends. */
export function canJoinNow(card: Pick<ForYouCard, "startsAt" | "endsAt" | "conferenceUrl">, now: number): boolean {
  return Boolean(card.conferenceUrl) && now >= card.startsAt - 10 * 60_000 && now < card.endsAt;
}

/**
 * Feed opens where the owner is needed: on Notifications while someone is
 * waiting for an answer, a live alert is running or a case was linked to;
 * otherwise on For you. A tab the owner picks always wins.
 */
export function defaultFeedTab(params: {
  waiting: number;
  live: boolean;
  linkedCase: boolean;
  searching: boolean;
}): FeedTab {
  return params.waiting > 0 || params.live || params.linkedCase || params.searching ? "notifications" : "for-you";
}

export function notificationsTabLabel(waiting: number): string {
  return waiting > 0 ? `Notifications (${waiting > 99 ? "99+" : waiting})` : "Notifications";
}

/** Starter topics for an owner whose memory is still empty. */
export const FOR_YOU_STARTER_TOPICS = [
  "Startups", "AI", "Personal finance", "Travel", "Fitness", "Cricket", "Formula 1", "Films",
] as const;

export const FEED_START_PROMPT =
  "Help me set up my Feed. Ask me a few short questions about my work, plans and interests, then save what matters to my memory so my Feed can suggest the right things.";

export const FEED_IDEAS_PROMPT =
  "Based on what you know about me, suggest a few things worth my attention today. Keep it short.";

export function feedFocusPrompt(text: string): string {
  return `For my Feed: ${text.trim()}\n\nSave this to my memory as a Feed preference so For you follows it.`;
}

export function feedTopicsPrompt(topics: readonly string[]): string {
  return `I'm interested in ${topics.join(", ")}. Save these to my memory as Feed interests so For you can suggest things about them.`;
}

export function meetingPrepPrompt(card: Pick<ForYouCard, "title" | "when"> & { kind?: ForYouCard["kind"] }): string {
  const day = card.kind === "upcoming" ? "" : ", today";
  return `Prepare a short brief for "${card.title}" (${card.when}${day}). Use only my already-connected Calendar, Mail and Drive context; do not ask to connect any new service.`;
}

export const INBOX_CATCH_UP_PROMPT =
  "Go through the emails waiting for my reply. For each, tell me in one line who it is from and what they need, then offer a short draft reply. Use only my already-connected Gmail.";

export const WEEK_PLAN_PROMPT =
  "My calendar is open for the next 7 days. Using what you know about my goals and plans, suggest how to use this week. Keep it short.";

export function suggestionPrompt(card: { kind: "news" | "idea"; title: string; summary: string; url: string | null }): string {
  return card.kind === "news"
    ? `Tell me more about this story and why it matters to me: "${card.title}". ${card.summary}${card.url ? ` Source: ${card.url}` : ""}`
    : `Help me act on this idea: "${card.title}". ${card.summary}`;
}
