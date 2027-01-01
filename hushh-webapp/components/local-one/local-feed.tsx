// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";

import { FeedForYouView } from "@/components/feed/feed-for-you-view";
import { CalendarClock, Check } from "@/components/icons";
import { LocalPageHeader, type LocalPageProps } from "@/components/local-one/local-page";
import { planTime } from "@/components/local-one/plan-time";
import { Checkbox } from "@/components/ui/checkbox";
import type { LocalAgentBridge, LocalFeed as Feed, LocalPlans } from "@/lib/desktop/agent";
import { notificationsTabLabel } from "@/lib/feed/for-you";
import { ROUTES } from "@/lib/navigation/routes";

const nothing = () => {};

/** The web's Feed, with ideas made on this computer. */
export function LocalFeed({ agent, onAsk }: LocalPageProps) {
  const [tab, setTab] = useState("for-you");
  const [feed, setFeed] = useState<Feed | "failed">();
  const [plans, setPlans] = useState<LocalPlans | "failed">();

  const read = useCallback(() => {
    void agent.getFeed().then(setFeed, () => setFeed("failed"));
    void agent.listPlans().then(setPlans, () => setPlans("failed"));
  }, [agent]);
  useEffect(() => {
    read();
    return agent.onNotice(read);
  }, [agent, read]);

  const ideas = feed && feed !== "failed" ? feed : null;
  const now = Date.now();
  const due =
    plans && plans !== "failed"
      ? plans.tasks.filter(({ completed, dueAt }) => !completed && dueAt && isDue(dueAt, now))
      : [];
  return (
    <>
      <LocalPageHeader
        title="Feed"
        tabs={{
          id: "feed",
          label: "Feed",
          queryParam: null,
          activeValue: tab,
          tabs: [
            { value: "for-you", label: "For you", href: ROUTES.ONE_FEED },
            { value: "notifications", label: notificationsTabLabel(due.length), href: ROUTES.ONE_FEED },
          ],
        }}
        onTab={setTab}
      />
      {tab === "for-you" ? (
        <FeedForYouView
          memory={!ideas ? "unknown" : ideas.status === "no_memory" ? "empty" : "has-memory"}
          loading={!feed}
          cards={[]}
          suggestions={ideas?.cards}
          picks={ideas}
          calendar="unknown"
          now={now}
          onAsk={onAsk}
          onHide={(id) => void agent.hideFeedCard(id.replace(/^pick:/, "")).then(read, read)}
          onOpenCalendar={nothing}
          onConnectCalendar={nothing}
        />
      ) : (
        <Notifications agent={agent} plans={plans} due={due} onChange={read} />
      )}
    </>
  );
}

/** Due today or before. A day without a time counts from its morning. */
function isDue(dueAt: string, now: number): boolean {
  const end = new Date(now);
  end.setHours(24, 0, 0, 0);
  return new Date(dueAt.includes("T") ? dueAt : `${dueAt}T00:00`).getTime() < end.getTime();
}

function Notifications({
  agent,
  plans,
  due,
  onChange,
}: {
  agent: LocalAgentBridge;
  plans: LocalPlans | "failed" | undefined;
  due: LocalPlans["tasks"];
  onChange: () => void;
}) {
  if (!plans)
    return (
      <p role="status" className="py-4 text-sm text-muted-foreground">
        Loading
      </p>
    );
  if (plans === "failed")
    return (
      <p role="alert" className="py-4 text-sm text-destructive">
        Your tasks couldn’t be read. Open this page again to retry.
      </p>
    );
  if (!due.length && !plans.schedules.length)
    return (
      <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
        <span
          aria-hidden
          className="mb-1 flex size-14 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
        >
          <Check className="size-7" />
        </span>
        <h2 className="text-xl font-semibold tracking-[-0.2px]">You’re all caught up</h2>
        <p className="max-w-[36ch] text-[15px] leading-snug text-[color:var(--app-secondary-label)]">
          Tasks that are due and prompts One runs on a schedule show up here.
        </p>
      </div>
    );
  return (
    <div className="space-y-5">
      {due.length ? (
        <Section title="Due">
          {due.map(({ id, title, dueAt }) => (
            <li key={id} className="flex items-center gap-3 px-4 py-3">
              <Checkbox
                aria-label={`Mark ${title} as done`}
                checked={false}
                onCheckedChange={() => void agent.setTaskCompleted(id, true).then(onChange, onChange)}
              />
              <Text title={title} detail={planTime(dueAt)} />
            </li>
          ))}
        </Section>
      ) : null}
      {plans.schedules.length ? (
        <Section title="Scheduled">
          {plans.schedules.map(({ id, title, nextAt }) => (
            <li key={id} className="flex items-center gap-3 px-4 py-3">
              <CalendarClock aria-hidden className="size-5 shrink-0 text-[color:var(--app-accent)]" />
              <Text title={title} detail={`Next ${planTime(nextAt)}`} />
            </li>
          ))}
        </Section>
      ) : null}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2">
      <h2 className="px-1 text-[15px] font-semibold">{title}</h2>
      <ul className="divide-y divide-[color:var(--app-separator)] rounded-[var(--app-card-radius-standard)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)]">
        {children}
      </ul>
    </section>
  );
}

function Text({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <p className="text-[15px]">{title}</p>
      <p className="text-sm text-[color:var(--app-secondary-label)]">{detail}</p>
    </div>
  );
}
