"use client";

import { useId, useState, type FormEvent, type KeyboardEvent } from "react";

import { ArrowUp, Calendar, Check, MessageCircle, Sparkle, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  canJoinNow,
  FEED_IDEAS_PROMPT,
  FEED_START_PROMPT,
  FOR_YOU_STARTER_TOPICS,
  feedFocusPrompt,
  feedTopicsPrompt,
  meetingPrepPrompt,
  type ForYouCard,
  type ForYouMemory,
} from "@/lib/feed/for-you";
import { cn } from "@/lib/utils";

export type ForYouCalendar = "connected" | "not-connected" | "unknown";

export type FeedForYouViewProps = {
  memory: ForYouMemory;
  /** First read of memory or Calendar still in flight, with nothing to show yet. */
  loading: boolean;
  cards: readonly ForYouCard[];
  calendar: ForYouCalendar;
  now: number;
  /** Hands a prompt to One chat; One answers there and saves what matters to memory. */
  onAsk: (prompt: string) => void;
  onHide: (cardId: string) => void;
  onOpenCalendar: () => void;
  onConnectCalendar: () => void;
};

const card = "rounded-[var(--app-card-radius-standard)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)]";
const secondaryText = "text-[color:var(--app-secondary-label)]";

/**
 * For you: what One suggests for the owner, made from their memory and the
 * apps they connected. Requests and alerts live in Notifications instead.
 */
export function FeedForYouView(props: FeedForYouViewProps) {
  const { memory, loading, cards, calendar } = props;
  const empty = memory === "empty";
  return (
    <div className="space-y-4 pb-2" data-testid="feed-for-you">
      {empty ? <EmptyMemoryHero onAsk={props.onAsk} /> : null}
      <FocusPrompt empty={empty} onAsk={props.onAsk} />
      {loading && !cards.length ? <CardSkeletons /> : null}
      {cards.length ? (
        <section aria-label="Today" className="space-y-3" data-testid="feed-for-you-cards">
          <h2 className="px-1 text-[15px] font-semibold text-[color:var(--app-label)]">Today</h2>
          {cards.map((item) => (
            <SuggestionCard key={item.id} card={item} now={props.now} onAsk={props.onAsk} onHide={props.onHide} onOpenCalendar={props.onOpenCalendar} />
          ))}
        </section>
      ) : null}
      {!loading && !cards.length && !empty ? <CaughtUp onAsk={props.onAsk} /> : null}
      {!loading && calendar === "not-connected" ? <ConnectCalendar onConnect={props.onConnectCalendar} /> : null}
      <p className={cn("px-4 pt-1 text-center text-xs", secondaryText)}>
        For you is made privately from your memory and the apps you connect. Requests and alerts are in Notifications.
      </p>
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
        <Sparkle aria-hidden="true" className="size-[18px] shrink-0 text-[color:var(--app-accent)]" />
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

function SuggestionCard({ card: item, now, onAsk, onHide, onOpenCalendar }: {
  card: ForYouCard;
  now: number;
  onAsk: (prompt: string) => void;
  onHide: (cardId: string) => void;
  onOpenCalendar: () => void;
}) {
  const join = canJoinNow(item, now) ? item.conferenceUrl : undefined;
  return (
    <article className={cn(card, "space-y-2.5 p-4")} data-testid="feed-for-you-card">
      <div className="flex items-center gap-2">
        <span className="inline-flex h-6 items-center gap-1 rounded-full bg-[color:var(--app-accent-tint)] px-2.5 text-xs font-semibold text-[color:var(--app-accent)]">
          <Calendar aria-hidden="true" className="size-3.5" />
          Today
        </span>
        <span className={cn("min-w-0 flex-1 break-words text-xs", secondaryText)}>{item.source}</span>
        <button
          type="button"
          aria-label={`Hide ${item.title} for today`}
          onClick={() => onHide(item.id)}
          className={cn("-my-2 -mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-[color:var(--app-accent-tint)]", secondaryText)}
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </div>
      <h3 className="break-words text-[17px] font-semibold leading-snug text-[color:var(--app-label)]">{item.title}</h3>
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

function CaughtUp({ onAsk }: { onAsk: (prompt: string) => void }) {
  return (
    <section className="flex flex-col items-center gap-2 px-4 py-6 text-center" data-testid="feed-for-you-caught-up">
      <span aria-hidden="true" className="mb-1 flex size-14 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
        <Check className="size-7" />
      </span>
      <h2 className="text-xl font-semibold tracking-[-0.2px] text-[color:var(--app-label)]">You’re all caught up</h2>
      <p className={cn("max-w-[36ch] text-[15px] leading-snug", secondaryText)}>
        Nothing new for you today. As One learns what you care about, suggestions show up here.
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
