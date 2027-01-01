"use client";

import { useId, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";

import { ArrowUp, ArrowUpRight, Calendar, CalendarClock, Check, Inbox, Lightbulb, MessageCircle, Newspaper, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  canJoinNow,
  FEED_IDEAS_PROMPT,
  FEED_START_PROMPT,
  FOR_YOU_STARTER_TOPICS,
  INBOX_CATCH_UP_PROMPT,
  WEEK_PLAN_PROMPT,
  feedFocusPrompt,
  feedTopicsPrompt,
  inboxTitle,
  meetingPrepPrompt,
  suggestionPrompt,
  type ForYouCard,
  type ForYouInbox,
  type ForYouMemory,
} from "@/lib/feed/for-you";
import type { PodForYouCard, PodForYouStatus } from "@/lib/services/pod-feed-for-you";
import { cn } from "@/lib/utils";

export type ForYouCalendar = "connected" | "not-connected" | "unknown";

export type FeedForYouViewProps = {
  memory: ForYouMemory;
  /** First read of memory or Calendar still in flight, with nothing to show yet. */
  loading: boolean;
  /** Calendar events still to come today. */
  cards: readonly ForYouCard[];
  /** The next days' events, shown when today holds nothing more. */
  upcoming?: readonly ForYouCard[];
  /** Calendar is connected and the coming week is empty. */
  weekClear?: boolean;
  inbox?: ForYouInbox | null;
  /** News and ideas the Private Sandbox picked from the Feed page of memory. */
  suggestions?: readonly PodForYouCard[];
  /** Private Sandbox owners only: whether picks are being made and why there are none. */
  picks?: { preparing: boolean; status: PodForYouStatus | null; generatedAt?: string | null } | null;
  calendar: ForYouCalendar;
  now: number;
  /** Hands a prompt to One chat; One answers there and saves what matters to memory. */
  onAsk: (prompt: string) => void;
  onHide: (cardId: string) => void;
  onOpenCalendar: () => void;
  onConnectCalendar: () => void;
  onOpenMail?: () => void;
};

const card = "rounded-[var(--app-card-radius-standard)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)]";
const secondaryText = "text-[color:var(--app-secondary-label)]";

/**
 * For you: what One suggests for the owner, made from their memory and the
 * apps they connected. Requests and alerts live in Notifications instead.
 */
export function FeedForYouView(props: FeedForYouViewProps) {
  const { memory, loading, cards, calendar } = props;
  const upcoming = props.upcoming ?? [];
  const suggestions = props.suggestions ?? [];
  const inbox = props.inbox ?? null;
  const empty = memory === "empty";
  const comingUp = !cards.length && !loading ? upcoming : [];
  const weekClear = Boolean(props.weekClear) && !loading && !cards.length && !upcoming.length;
  // Cards from an earlier day stay, titled Earlier, until today's arrive.
  const earlier = suggestions.length > 0 && madeBeforeToday(props.picks?.generatedAt, props.now);
  const preparing = Boolean(props.picks?.preparing) && (!suggestions.length || earlier) && !empty;
  const todaysPicks = earlier ? [] : suggestions;
  const anything = cards.length + comingUp.length + suggestions.length + (inbox ? 1 : 0) + (weekClear ? 1 : 0) > 0;
  return (
    <div className="space-y-4 pb-2" data-testid="feed-for-you">
      {empty ? <EmptyMemoryHero onAsk={props.onAsk} /> : null}
      <FocusPrompt empty={empty} onAsk={props.onAsk} />
      {loading && !anything ? <CardSkeletons /> : null}
      {cards.length || inbox ? (
        <section aria-label="Today" className="space-y-3" data-testid="feed-for-you-cards">
          <SectionTitle>Today</SectionTitle>
          {cards.map((item) => (
            <CalendarCard key={item.id} card={item} now={props.now} onAsk={props.onAsk} onHide={props.onHide} onOpenCalendar={props.onOpenCalendar} />
          ))}
          {inbox ? <InboxCard inbox={inbox} onAsk={props.onAsk} onHide={props.onHide} onOpenMail={props.onOpenMail} /> : null}
        </section>
      ) : null}
      {comingUp.length || weekClear ? (
        <section aria-label="Coming up" className="space-y-3" data-testid="feed-for-you-upcoming">
          <SectionTitle>Coming up</SectionTitle>
          {comingUp.map((item) => (
            <CalendarCard key={item.id} card={item} now={props.now} onAsk={props.onAsk} onHide={props.onHide} onOpenCalendar={props.onOpenCalendar} />
          ))}
          {weekClear ? <WeekClearCard onAsk={props.onAsk} onOpenCalendar={props.onOpenCalendar} /> : null}
        </section>
      ) : null}
      {todaysPicks.length || preparing ? (
        <section aria-label="Picked for you" className="space-y-3" data-testid="feed-for-you-picks">
          <SectionTitle>Picked for you</SectionTitle>
          {todaysPicks.map((item) => (
            <PickCard key={item.id} card={item} onAsk={props.onAsk} onHide={props.onHide} />
          ))}
          {preparing ? <PicksPreparing compact={earlier} /> : null}
        </section>
      ) : null}
      {earlier ? (
        <section aria-label="Earlier" className="space-y-3" data-testid="feed-for-you-earlier">
          <SectionTitle>Earlier</SectionTitle>
          {suggestions.map((item) => (
            <PickCard key={item.id} card={item} onAsk={props.onAsk} onHide={props.onHide} />
          ))}
        </section>
      ) : null}
      {!loading && !anything && !preparing && !empty ? <CaughtUp onAsk={props.onAsk} /> : null}
      {props.picks?.status === "background_off" && !empty ? <BackgroundOff /> : null}
      {!loading && calendar === "not-connected" ? <ConnectCalendar onConnect={props.onConnectCalendar} /> : null}
      <p className={cn("px-4 pt-1 text-center text-xs", secondaryText)}>
        For you is made privately from your memory and the apps you connect. Requests and alerts are in Notifications.
      </p>
    </div>
  );
}

function SectionTitle({ children }: { children: string }) {
  return <h2 className="px-1 text-[15px] font-semibold text-[color:var(--app-label)]">{children}</h2>;
}

function CardHeader({ icon, label, source, hideLabel, onHide }: {
  icon: ReactNode;
  label: string;
  source: string;
  hideLabel: string;
  onHide: () => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="inline-flex h-6 items-center gap-1 rounded-full bg-[color:var(--app-accent-tint)] px-2.5 text-xs font-semibold text-[color:var(--app-accent)]">
        {icon}
        {label}
      </span>
      <span className={cn("min-w-0 flex-1 break-words text-xs", secondaryText)}>{source}</span>
      <button
        type="button"
        aria-label={hideLabel}
        onClick={onHide}
        className={cn("-my-2 -mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-[color:var(--app-accent-tint)]", secondaryText)}
      >
        <X aria-hidden="true" className="size-4" />
      </button>
    </div>
  );
}

function EmptyMemoryHero({ onAsk }: { onAsk: (prompt: string) => void }) {
  return (
    <section className={cn(card, "flex flex-col items-center gap-2 px-5 py-7 text-center")} data-testid="feed-for-you-empty-memory">
      <span aria-hidden="true" className="mb-1 flex size-14 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
        <MessageCircle className="size-7" />
      </span>
      <h2 className="text-xl font-semibold tracking-[-0.2px] text-[color:var(--app-label)]">Your feed starts with a conversation</h2>
      <p className={cn("max-w-[34ch] text-[15px] leading-snug", secondaryText)}>
        One doesn’t know much about you yet. Chat about your work, plans and interests, and suggestions start showing up here.
      </p>
      <Button type="button" size="action" className="mt-2 rounded-full px-6" onClick={() => onAsk(FEED_START_PROMPT)}>
        Talk to One
      </Button>
    </section>
  );
}

function FocusPrompt({ empty, onAsk }: { empty: boolean; onAsk: (prompt: string) => void }) {
  const id = useId();
  const [text, setText] = useState("");
  const [topics, setTopics] = useState<string[]>([]);
  const trimmed = text.trim();
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!trimmed) return;
    onAsk(feedFocusPrompt(trimmed));
    setText("");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) submit(event);
  };
  return (
    <section
      aria-labelledby={`${id}-label`}
      className="space-y-3 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] p-3.5"
      data-testid="feed-for-you-prompt"
    >
      <div className="flex items-center gap-2 px-0.5">
        <Lightbulb aria-hidden="true" className="size-[18px] shrink-0 text-[color:var(--app-accent)]" />
        <label id={`${id}-label`} htmlFor={`${id}-input`} className="text-[15px] font-semibold text-[color:var(--app-label)]">
          {empty ? "Or tell One what you want to see" : "What should your feed focus on?"}
        </label>
      </div>
      <form onSubmit={submit} className="flex items-end gap-2 rounded-[14px] bg-[color:var(--app-card-surface-default-solid)] py-1.5 pl-3 pr-1.5 ring-1 ring-inset ring-[color:var(--app-separator)] focus-within:ring-2 focus-within:ring-[color:var(--app-accent)]">
        <textarea
          id={`${id}-input`}
          rows={2}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          maxLength={500}
          placeholder={empty ? "I’m into startups and F1, planning a Goa trip" : "More startup news, less crypto"}
          className="min-h-[44px] flex-1 resize-none bg-transparent py-1.5 text-[16px] leading-snug text-[color:var(--app-label)] outline-none placeholder:text-[color:var(--app-secondary-label)]"
        />
        <Button type="submit" size="icon" aria-label="Send to One" disabled={!trimmed} className="size-11 shrink-0 rounded-full">
          <ArrowUp className="size-5" aria-hidden="true" />
        </Button>
      </form>
      {empty ? (
        <div className="space-y-2.5">
          <p className={cn("px-0.5 text-[13px]", secondaryText)}>Or pick a few to start:</p>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Starter topics">
            {FOR_YOU_STARTER_TOPICS.map((topic) => {
              const on = topics.includes(topic);
              return (
                <button
                  key={topic}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setTopics((current) => on ? current.filter((value) => value !== topic) : [...current, topic])}
                  className={cn(
                    "inline-flex min-h-11 items-center gap-1.5 rounded-full border px-4 text-[14px] transition-colors",
                    on
                      ? "border-[color:var(--app-accent)] bg-[color:var(--app-card-surface-default-solid)] font-medium text-[color:var(--app-accent)]"
                      : "border-[color:var(--app-separator)] text-[color:var(--app-label)]",
                  )}
                >
                  {on ? <Check aria-hidden="true" className="size-3.5" /> : null}
                  {topic}
                </button>
              );
            })}
          </div>
          {topics.length ? (
            <Button type="button" size="action" className="w-full rounded-full" onClick={() => { onAsk(feedTopicsPrompt(topics)); setTopics([]); }}>
              Send {topics.length === 1 ? "1 topic" : `${topics.length} topics`} to One
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function CalendarCard({ card: item, now, onAsk, onHide, onOpenCalendar }: {
  card: ForYouCard;
  now: number;
  onAsk: (prompt: string) => void;
  onHide: (cardId: string) => void;
  onOpenCalendar: () => void;
}) {
  const join = canJoinNow(item, now) ? item.conferenceUrl : undefined;
  const today = item.kind !== "upcoming";
  return (
    <article className={cn(card, "space-y-2.5 p-4")} data-testid="feed-for-you-card">
      <CardHeader
        icon={today ? <Calendar aria-hidden="true" className="size-3.5" /> : <CalendarClock aria-hidden="true" className="size-3.5" />}
        label={today ? "Today" : "Coming up"}
        source={item.source}
        hideLabel={today ? `Hide ${item.title} for today` : `Hide ${item.title}`}
        onHide={() => onHide(item.id)}
      />
      <h3 className="break-words text-[18px] font-semibold leading-snug tracking-[-0.01em] text-[color:var(--app-label)]">{item.title}</h3>
      <p className={cn("text-sm", secondaryText)}>{item.when}</p>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="button" size="action" className="rounded-full" onClick={() => onAsk(meetingPrepPrompt(item))}>
          Prepare with One
        </Button>
        {join ? (
          <Button asChild variant="secondary" size="action" className="rounded-full">
            <a href={join} target="_blank" rel="noopener noreferrer">Join call</a>
          </Button>
        ) : (
          <Button type="button" variant="secondary" size="action" className="rounded-full" onClick={onOpenCalendar}>
            Open Calendar
          </Button>
        )}
      </div>
    </article>
  );
}

function InboxCard({ inbox, onAsk, onHide, onOpenMail }: {
  inbox: ForYouInbox;
  onAsk: (prompt: string) => void;
  onHide: (cardId: string) => void;
  onOpenMail?: () => void;
}) {
  return (
    <article className={cn(card, "space-y-2.5 p-4")} data-testid="feed-for-you-inbox">
      <CardHeader
        icon={<Inbox aria-hidden="true" className="size-3.5" />}
        label="Inbox"
        source="From Gmail"
        hideLabel="Hide emails waiting for a reply for today"
        onHide={() => onHide("gmail:needs-reply")}
      />
      <h3 className="text-[18px] font-semibold leading-snug tracking-[-0.01em] text-[color:var(--app-label)]">{inboxTitle(inbox.count)}</h3>
      <ul className="space-y-1">
        {inbox.lines.map((line) => (
          <li key={line.id} className={cn("break-words text-sm", secondaryText)}>
            <span className="font-medium text-[color:var(--app-label)]">{line.from}</span> · {line.subject}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="button" size="action" className="rounded-full" onClick={() => onAsk(INBOX_CATCH_UP_PROMPT)}>
          Catch up with One
        </Button>
        {onOpenMail ? (
          <Button type="button" variant="secondary" size="action" className="rounded-full" onClick={onOpenMail}>
            Open Mail
          </Button>
        ) : null}
      </div>
    </article>
  );
}

function WeekClearCard({ onAsk, onOpenCalendar }: { onAsk: (prompt: string) => void; onOpenCalendar: () => void }) {
  return (
    <article className={cn(card, "space-y-2.5 p-4")} data-testid="feed-for-you-week-clear">
      <span className="inline-flex h-6 items-center gap-1 rounded-full bg-[color:var(--app-accent-tint)] px-2.5 text-xs font-semibold text-[color:var(--app-accent)]">
        <CalendarClock aria-hidden="true" className="size-3.5" />
        Your week
      </span>
      <h3 className="text-[18px] font-semibold leading-snug tracking-[-0.01em] text-[color:var(--app-label)]">Nothing on your calendar for 7 days</h3>
      <p className={cn("text-sm", secondaryText)}>A good time to plan something. One can suggest how to use the week.</p>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="button" size="action" className="rounded-full" onClick={() => onAsk(WEEK_PLAN_PROMPT)}>
          Plan my week with One
        </Button>
        <Button type="button" variant="secondary" size="action" className="rounded-full" onClick={onOpenCalendar}>
          Open Calendar
        </Button>
      </div>
    </article>
  );
}

function PickCard({ card: item, onAsk, onHide }: {
  card: PodForYouCard;
  onAsk: (prompt: string) => void;
  onHide: (cardId: string) => void;
}) {
  const news = item.kind === "news";
  // A picture that fails to load leaves the card as it would be without one.
  const [pictureFailed, setPictureFailed] = useState(false);
  const picture = news && item.image && !pictureFailed ? item.image : null;
  return (
    <article
      className={cn(
        card,
        "overflow-hidden",
        !news && "bg-[linear-gradient(160deg,var(--app-accent-tint),transparent_55%),var(--app-card-surface-default-solid)]",
      )}
      data-testid="feed-for-you-pick"
      data-kind={item.kind}
    >
      {picture ? (
        <div className="relative aspect-[16/9] max-h-[260px] w-full overflow-hidden bg-[color:var(--app-separator)]">
          {/* eslint-disable-next-line @next/next/no-img-element -- a story's own picture, from its publisher; next/image cannot take every host. */}
          <img
            src={picture}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setPictureFailed(true)}
            className="absolute inset-0 size-full object-cover"
            data-testid="feed-for-you-pick-image"
          />
        </div>
      ) : null}
      <div className="space-y-2.5 p-4">
        <CardHeader
          icon={news ? <Newspaper aria-hidden="true" className="size-3.5" /> : <Lightbulb aria-hidden="true" className="size-3.5" />}
          label={news ? "News" : "Idea"}
          source={news ? (item.source ?? "") : (item.topic || "")}
          hideLabel={`Hide ${item.title}`}
          onHide={() => onHide(`pick:${item.id}`)}
        />
        <h3 className="line-clamp-3 break-words text-[18px] font-semibold leading-snug tracking-[-0.01em] text-[color:var(--app-label)]">
          {item.title}
        </h3>
        {item.summary ? (
          <p className={cn("line-clamp-3 text-[15px] leading-relaxed", secondaryText)}>{item.summary}</p>
        ) : null}
        {item.why ? (
          <p className="inline-flex max-w-full items-start gap-1.5 rounded-full bg-[color:var(--app-accent-tint)] px-2.5 py-1 text-[13px] leading-snug text-[color:var(--app-label)]">
            <Lightbulb aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-[color:var(--app-accent)]" />
            <span className="min-w-0 break-words">{item.why}</span>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button type="button" size="action" className="rounded-full" onClick={() => onAsk(suggestionPrompt(item))}>
            <MessageCircle aria-hidden="true" className="size-4" />
            {news ? "Ask One" : "Do this with One"}
          </Button>
          {news && item.url ? (
            <Button asChild variant="secondary" size="action" className="rounded-full">
              <a href={item.url} target="_blank" rel="noopener noreferrer">
                Read <ArrowUpRight aria-hidden="true" className="size-4" />
              </a>
            </Button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

/** True when the cards were made on an earlier local day than `now`. */
export function madeBeforeToday(generatedAt: string | null | undefined, now: number): boolean {
  if (!generatedAt) return false;
  const made = new Date(generatedAt);
  if (Number.isNaN(made.getTime())) return false;
  return made.toDateString() !== new Date(now).toDateString() && made.getTime() < now;
}

function PicksPreparing({ compact = false }: { compact?: boolean }) {
  return (
    <div role="status" className={cn(card, "overflow-hidden")} data-testid="feed-for-you-picks-preparing">
      {compact ? null : <div className="aspect-[16/9] max-h-[260px] w-full animate-pulse bg-[color:var(--app-separator)]" />}
      <div className="space-y-3 p-4">
        <p className={cn("text-sm", secondaryText)}>One is picking news and ideas for you</p>
        {compact ? null : (
          <>
            <div className="h-5 w-3/4 animate-pulse rounded bg-[color:var(--app-separator)]" />
            <div className="h-4 w-1/2 animate-pulse rounded bg-[color:var(--app-separator)]" />
          </>
        )}
      </div>
    </div>
  );
}

function BackgroundOff() {
  return (
    <p className={cn("px-4 text-center text-sm", secondaryText)} data-testid="feed-for-you-background-off">
      News and ideas need background work turned on for your Private Sandbox.
    </p>
  );
}

function CaughtUp({ onAsk }: { onAsk: (prompt: string) => void }) {
  return (
    <section className="flex flex-col items-center gap-2 px-4 py-6 text-center" data-testid="feed-for-you-caught-up">
      <span aria-hidden="true" className="mb-1 flex size-14 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
        <Check className="size-7" />
      </span>
      <h2 className="text-xl font-semibold tracking-[-0.2px] text-[color:var(--app-label)]">You’re all caught up</h2>
      <p className={cn("max-w-[36ch] text-[15px] leading-snug", secondaryText)}>
        Tell One what you’re into above, or chat with One, and news and ideas for you show up here.
      </p>
      <Button type="button" size="action" variant="secondary" className="mt-2 rounded-full px-5" onClick={() => onAsk(FEED_IDEAS_PROMPT)}>
        Ask One for ideas
      </Button>
    </section>
  );
}

function ConnectCalendar({ onConnect }: { onConnect: () => void }) {
  return (
    <div className={cn(card, "flex items-center gap-3 px-4 py-3")} data-testid="feed-for-you-connect-calendar">
      <Calendar aria-hidden="true" className="size-5 shrink-0 text-[color:var(--app-accent)]" />
      <p className="min-w-0 flex-1 text-sm text-[color:var(--app-label)]">Connect Calendar to see today’s meetings here.</p>
      <Button type="button" variant="secondary" size="action" className="shrink-0 rounded-full" onClick={onConnect}>
        Connect
      </Button>
    </div>
  );
}

function CardSkeletons() {
  return (
    <div role="status" aria-label="Loading suggestions" className="space-y-3" data-testid="feed-for-you-loading">
      {[0, 1].map((key) => (
        <div key={key} className={cn(card, "space-y-3 p-4")}>
          <div className="h-5 w-24 animate-pulse rounded-full bg-[color:var(--app-separator)]" />
          <div className="h-5 w-3/4 animate-pulse rounded bg-[color:var(--app-separator)]" />
          <div className="h-4 w-1/2 animate-pulse rounded bg-[color:var(--app-separator)]" />
        </div>
      ))}
    </div>
  );
}
